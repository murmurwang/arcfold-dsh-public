import { setImmediate as yieldToHost } from 'node:timers/promises';
import { canonicalJson, digest, fail } from './contracts.mjs';
import { mkdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUserMessage, HarnessError, LlmError } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { TreeRepository } from './repository.mjs';
import { TreeTestLedger, TREE_TEST_SCOPE } from './experiment-budget.mjs';
import { BudgetLedger } from '../budget.mjs';
import { openOwnedWebBudget } from '../web-budget-recovery.mjs';
import { DeepSeekTransport } from '../deepseek-transport.mjs';
import { registerTreeRequestAuthority, ownEvidenceDirectory } from '../native-request-authority.mjs';
import { ScriptArtifacts, MethodScriptBroker } from './scripts.mjs';
import { SnapshotService, ConfinedWorkspaceIO } from './snapshots.mjs';
import { canonicalPath, processPolicy, beneath } from './host-process.mjs';
import { TreeJobs, retiredJob } from './jobs.mjs';
import { TreeModelOwner } from './model-owner.mjs';
import { NativeSources, ExperienceService } from './experience.mjs';
import { backgroundTextBytes, ContextBuilder, mountTreeContext } from './context.mjs';
import { AttributionService } from './attribution.mjs';
import { TreeService } from './tree.mjs';
import { measureEpisode, projected } from './episode-capacity.mjs';
import { EpisodeScheduler } from './episode-scheduler.mjs';
import { ConsolidationService } from './consolidation.mjs';
import { WriterRouter, itemInput } from './learning.mjs';
import { CheckpointLearningService, LEARNING_CHECKPOINT_TURNS } from './checkpoint-learning.mjs';
import { CHECKPOINT_LEARNING } from './checkpoint-prompt.mjs';
import { VerificationService } from './verification.mjs';
import { InductionService } from './induction.mjs';
import { INDUCTION_PROTOCOL } from './induction-prompt.mjs';
import { EpisodeSignals, evidenceResolver } from './signals.mjs';
import { MetricsService } from './metrics.mjs';
import { SignalReflectionService } from './signal-reflection.mjs';
import { REFLECTION_PROTOCOL } from './reflection-prompt.mjs';
import { LocalReports } from './reports.mjs';
import { HookService, mountHookContext } from './hooks.mjs';
import { TreeUIService, bindTurnSnapshot } from './ui.mjs';
import { mountTreeTools, nativeTreeCall } from './tools.mjs';
import { TreeTokenCounter } from './token-counter.mjs';
import { bindNativeTurnSelection, captureNativeSelection, nativeModel, nativeModelConfig, NativeInputEstimate } from './native-models.mjs';
import { NativeModelRecords } from './native-model-records.mjs';
import { AnswerReview, reviewModel } from './answer-review.mjs';
import { ReadScope } from './read-scope.mjs';
import { StartupTiming, untimed } from '../startup-timing.mjs';

const program = { kind: 'program', id: 'tree-runtime' };
const done = new Set(['committed', 'failed', 'invalid_output', 'stale', 'cancelled']);
const busy = new Set(['NODE_BUSY', 'NODE_ORDER', 'LEARNING_UNKNOWN', 'LEARNING_PAUSED', 'chatgpt_background_paused', 'WORKER_BUSY', 'WRITER_BUSY']);

function sameDurablePrefix(before, events) {
  if (events.length < before.length) return false;
  // Compare exactly the canonical representation used by the original check.
  // Bound temporary objects and strings to one batch, even for long sessions.
  for (let start = 0; start < before.length; start += 128) {
    const end = Math.min(start + 128, before.length);
    if (canonicalJson(before.slice(start, end)) !== canonicalJson(events.slice(start, end))) return false;
  }
  return true;
}

// Keep preparation and the last synchronous dispatch check in one admission
// interval. Requests already on the wire may overlap; no paid request is retried.
class AdmissionQueue {
  constructor(limit) { this.limit = limit; this.active = 0; this.waiters = []; }
  acquire(signal) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const entry = { grant: () => {
        signal?.removeEventListener('abort', abort); this.active++;
        let released = false;
        resolve(() => { if (released) return; released = true; this.active--; this.drain(); });
      } };
      const abort = () => { this.waiters = this.waiters.filter(v => v !== entry); reject(signal.reason); };
      signal?.addEventListener('abort', abort, { once: true }); this.waiters.push(entry); this.drain();
    });
  }
  drain() { while (this.active < this.limit && this.waiters.length) this.waiters.shift().grant(); }
}

// Keep one immutable validated copy. Raw reader arrays can be released
// immediately after the first source lookup, including on recovery.
class RuntimeSources extends NativeSources {
  #validatedLogs = new WeakSet();
  constructor(logs) {
    super({ readSession: id => ({ sessionId: id, durable: logs.has(id), events: logs.get(id) }) });
    this.logs = logs;
  }
  events(id) {
    const current = this.logs.get(id);
    if (this.#validatedLogs.has(current)) return current;
    const events = super.events(id);
    this.#validatedLogs.add(events);
    this.logs.set(id, events);
    return events;
  }
}

class RuntimeContextBuilder extends ContextBuilder {
  capture(sessionId, role = 'main') {
    const { key: _key, ...value } = super.capture(sessionId, role);
    const branchId = this.repo.meta().attributionSelections?.[sessionId]?.nodeId;
    if (branchId) {
      const ids = new Set(this.repo.list('tree_nodes', n => !n.deleted && this.repo.ancestors(n.id).some(a => a.id === branchId)).map(n => n.id));
      value.segments = value.segments.map(segment => {
        if (segment.key !== 'global-overview') return segment;
        const overview = JSON.parse(segment.text).globalOverview.filter(n => ids.has(n.id));
        return { ...segment, text: canonicalJson({ globalOverview: overview, selectedBranchId: branchId }), version: digest([branchId, overview]),
          sourceRefs: overview.flatMap(n => this.summary(this.repo.get('tree_nodes', n.id))?.sourceRefs ?? []), summaryVersions: segment.summaryVersions.filter(s => ids.has(s.nodeId)) };
      });
    }
    if (role === 'main') {
      const turn = this.repo.get('tree_turns', value.turnId), sources = turn.userSourceRefs.map(this.resolveSource);
      const authority = { logicalTurnId: turn.id, assignmentRevision: turn.assignmentRevision,
        // Name and root path of each current goal, so main sees every turn what
        // the turn is filed under. Goals are adjusted before the answer by
        // attribution; main does not revise them.
        nodes: turn.nodeIds.map(id => { const node = this.repo.get('tree_nodes', id); return { id, name: node.name, expectedRevision: node.revision,
          path: this.repo.ancestors(id).map(n => ({ id: n.id, name: n.name, expectedRevision: n.revision })) }; }),
        backgroundOrder: value.segments.filter(s => s.nodeId !== null).map(s => s.nodeId),
        evidence: sources.filter(Boolean).map(s => ({ id: s.id, messageId: s.ref.messageId })), fileRefs: [],
        instruction: '以最后一份编号表及其后续turnAuthorityUpdate为准。更新按顺序覆盖同名字段，没写的沿用；evidence整组替换。turnAuthorityUpdate为revisions时，nodes只列变了的版本，按编号更新nodes及各path里的expectedRevision。工具参数必须逐字使用更新后的版本和本轮证据编号。编号表不增加执行授权。nodes是本轮当前目标，path从根到当前目标。按backgroundOrder从当前目标往上看背景。目标已在回答前调整好，你不修改目标。' };
      value.segments = [...value.segments, { key: `turn-authority:${digest([...turn.nodeIds].sort())}`, nodeId: null, version: digest(authority), text: canonicalJson(authority), sourceRefs: turn.userSourceRefs, itemVersions: [], summaryVersions: [] }];
      value.renderedHash = digest(value.segments); value.bytes = backgroundTextBytes(value.segments.map(s => s.text));
    }
    // A turn assigned elsewhere advances the global counter even if no
    // component of this request changed. Keep the revision for audit, but
    // compare the actual scoped input, including authority and source versions.
    const { treeRevision: _auditRevision, ...mainInput } = value;
    return { ...value, key: digest(role === 'main' ? mainInput : value) };
  }
}

/** Composition around DSH's existing loop. This scheduler runs owned jobs only;
 * it never follows up a main Agent or invents another human turn. */
const retiredConsolidation = job => job.role === 'consolidation' && !job.trigger?.nativeCompaction &&
  job.input?.outputProtocol !== INDUCTION_PROTOCOL;

export class TreeRuntime {
  constructor({ repository, host, createUserMessage, defineTool, modelConfig, ledgerLookup, resourcesFor, artifacts, createWriterOptions,
    jobs, owner, inputTokenCount, tokenCounter, annotations, browserScope, snapshotsFor, episodePolicy, followConversationModel = false, nativeModels = false,
    learningExamplesAndAnswerReview = false, answerReviewModel = null, answerReviewCatalog = async () => [], readReviewDocument }) {
    Object.assign(this, { repo: repository, host, createUserMessage, defineTool, modelConfig, resourcesFor });
    this.logs = new Map(); this.mainAgents = new Map(); this.settlements = new Map(); this.workers = new Map(); this.closed = false;
    this.admissions = new AdmissionQueue(1); this.requestSlots = new AdmissionQueue(nativeModels ? 3 : 2);
    this.workerSlots = nativeModels ? new AdmissionQueue(1) : this.requestSlots; this.mainAdmissions = new Map(); this.shutdown = new AbortController();
    this.enabled = true;
    this.nativeModels = nativeModels;
    this.answerReview = new AnswerReview({ enabled: learningExamplesAndAnswerReview, defaultModel: answerReviewModel,
      runtime: this, catalog: answerReviewCatalog, readDocument: readReviewDocument });
    this.sources = new RuntimeSources(this.logs);
    this.resolveSource = evidenceResolver(repository, ref => this.sources.resolve(ref));
    // Host-frozen logs are replaced on refresh. Array identity also catches a
    // rewritten middle event; length/last cover synthetic append-only hosts.
    this.readScope = new ReadScope(repository, () => [...this.logs].flatMap(([id, events]) => [id, events, events.length, events.at(-1)]));
    const options = { repository, resolveSource: this.resolveSource, sources: this.sources, context: () => ({ actor: program }) };
    this.experience = new ExperienceService(options); this.builder = new RuntimeContextBuilder(options);
    this.jobs = jobs ?? new TreeJobs({ repository, assertSources: rows => rows.every(s => Boolean(this.resolveSource(s.ref))) });
    this.jobs.assertSources = rows => rows.every(s => Boolean(this.resolveSource(s.ref)));
    this.owner = owner ?? new TreeModelOwner({ jobs: this.jobs, host, createUserMessage, ledgerLookup, inputTokenCount });
    this.tokenCounter = tokenCounter;
    if (tokenCounter) {
      this.owner.prepareInput = options => tokenCounter.prepare(options);
      if (tokenCounter.count) this.owner.inputTokenCount = options => tokenCounter.count(options);
    }
    this.owner.verifyMainInput = (job, request) => this.verifyMainInput(job, request);
    this.owner.applyResult = (result, context) => this.applyResult(result, context);
    // Attribution is already enclosed in the main admission interval. Other
    // roles may overlap on the wire, but commit only between main admissions.
    this.owner.beforeResult = job => job.role === 'attribution' || job.trigger.nativeCompaction ? undefined : this.admissions.acquire(this.shutdown.signal);
    this.consolidation = new ConsolidationService({ repository });
    // Bind background work to the originating durable job rather than to a
    // mutable global selection shared by several conversations.
    const sourceForBackground = (origin = {}) => {
      if (!followConversationModel) return null;
      let parent = origin.parentJobId && this.repo.get('tree_jobs', origin.parentJobId);
      if (origin.parentJobId && !parent) fail('MODEL_SOURCE_MISSING', 'The originating background model job is unavailable');
      if (!parent && origin.turnId) {
        parent = this.repo.list('tree_jobs', j => j.role === 'main' && j.trigger?.turnId === origin.turnId)[0];
        if (!parent) fail('MODEL_SOURCE_MISSING', 'The originating conversation model job is unavailable');
      }
      if (!parent && origin.nodeIds?.length) parent = this.repo.list('tree_jobs', j => j.role === 'main' && j.status === 'committed' && j.nodeIds.some(id => origin.nodeIds.includes(id)))
        .sort((a, b) => (b.enqueuedOrder ?? 0) - (a.enqueuedOrder ?? 0) || b.id.localeCompare(a.id))[0];
      return parent ?? null;
    };
    this.backgroundModelConfig = (role, origin = {}) => {
      if (!followConversationModel) return modelConfig(role);
      const source = origin.agent ? origin.selection ?? origin.agent.model?.current?.() ?? origin.agent.model
        : sourceForBackground(origin)?.modelConfig;
      const plan = this.nativeModels && this.host.get('arcfoldChatGPTPlan');
      const selected = plan && role !== 'attribution' && !origin.nativeCompaction ? plan.backgroundSelection(source, role) : source;
      return modelConfig(role, origin.agent, selected);
    };
    this.backgroundModelConfig.source = sourceForBackground;
    if (episodePolicy != null && typeof episodePolicy !== 'function') fail('TREE_CONFIG','Episode policy must be a trusted synchronous function');
    this.episodes = new EpisodeScheduler({ repo: repository, allow: episodePolicy, resolveSource: this.resolveSource,
      capacity:(packet,scope)=>{
        const config=this.backgroundModelConfig('learning',this.episodeOrigin(packet.input,scope));
        const meter=this.host.get?.('tokenMeter') ?? this.host.tokenMeter;
        return measureEpisode(config,projected(config,packet),{meter});
      },
      invoke: packet => this.invokeEpisode(packet) });
    this.jobs.assertEpisode = job => this.verifyEpisode(job);
    this.writers = new WriterRouter({ repository, jobs: this.jobs, modelConfig: this.backgroundModelConfig, artifacts, createWriterOptions, defineTool });
    this.owner.mountWriterTools = (ctx, job) => this.writers.mount(ctx, job);
    this.signals = new EpisodeSignals({ repository, resolveSource: this.resolveSource, experience: this.experience, readScope: this.readScope });
    const common = { repository, jobs: this.jobs, modelConfig: this.backgroundModelConfig, experience: this.experience, contextBuilder: this.builder, writerRouter: this.writers };
    this.learning = new CheckpointLearningService({ ...common, signals: this.signals, learningExamplesAndAnswerReview });
    this.verification = new VerificationService(common);
    this.signalReflection = new SignalReflectionService({ ...common, learning: this.learning });
    this.induction = new InductionService({ ...common, learning: this.learning });
    this.reports = new LocalReports({ repository, resolveSource: this.resolveSource });
    this.metrics = new MetricsService({ repository, experience: this.experience, signals: this.signals, readScope: this.readScope });
    this.attribution = new AttributionService({ repository, sources: this.sources, contextBuilder: this.builder, jobs: this.jobs, modelOwner: this.owner,
      modelConfig: (agent, selection) => this.backgroundModelConfig('attribution', { agent, selection }), cancelJob: id => this.owner.handles.get(id)?.agent.cancel({ kind: 'user', message: 'Attribution cancelled' }, { keepInbox: false }) });
    this.ui = new TreeUIService({ repository, resolveSource: this.resolveSource, metrics: this.metrics, reports: this.reports,
      answerReview: this.answerReview, attribution: this.attribution, selectBranch: (payload, context, requestId) => this.selectBranch(payload, context, requestId),
      snapshotsFor: snapshotsFor ?? (context => {
        const session = this.host.sessions.get(context.sessionId);
        if (!session) fail('SNAPSHOT_UNAVAILABLE', 'Open the originating session before restoring its workspace');
        return this.resourcesFor(this.host.workingDirectory.get(session), context).snapshots;
      }), browserScope: browserScope ?? (context => {
        const known = this.mainAgents.has(context.sessionId) || this.repo.list('tree_turns', t => t.sessionId === context.sessionId).length;
        return known ? { nodeIds: this.repo.list('tree_nodes', n => !n.deleted).map(n => n.id) } : null;
      }) });
  }
  // A diagnostic only records, so it must never take the host down. Many callers
  // run it inside a .catch, where a throw became an unhandled error and the host
  // exited (12/17: tree.sqlite locked past the busy timeout). When the write
  // fails the entry goes to stderr and waits in memory, bounded, for the next
  // successful write. Other writes keep their own error handling.
  static PENDING_DIAGNOSTICS = 100;
  diagnostic(kind, error, extra = {}) {
    const value = { kind, code: error.code ?? 'HOST_ERROR', message: error.message, ...extra };
    const pending = this.pendingDiagnostics ??= [], dropped = this.droppedDiagnostics ?? 0;
    // With entries waiting, the request differs from an earlier identical one, so
    // its receipt cannot short-circuit the write and lose them.
    const requestId = digest(['runtime-diagnostic', value, ...(pending.length || dropped ? [pending.map(p => p.id), dropped] : [])]);
    try {
      this.repo.command('recordTreeRuntimeDiagnostic', { requestId, expected: {}, input: value }, program, () => {
        const meta = this.repo.meta(), added = {};
        for (const entry of pending) added[entry.id] = entry.record;
        added[digest(value)] = { ...value, at: this.repo.now() };
        if (dropped) {
          const note = { kind: 'diagnostics_dropped', code: 'DIAGNOSTICS_DROPPED', message: `${dropped} diagnostics were dropped while the tree database could not be written`, count: dropped };
          added[digest([note, requestId])] = { ...note, at: this.repo.now() };
        }
        this.repo.save('tree_meta', { ...meta, runtimeDiagnostics: { ...meta.runtimeDiagnostics, ...added } }, meta.revision); return value;
      });
      this.pendingDiagnostics = []; this.droppedDiagnostics = 0;
    } catch (failure) {
      try { console.error('arcfold: runtime diagnostic not saved', JSON.stringify({ ...value, saveError: failure?.code ?? failure?.message })); } catch {}
      pending.push({ id: digest(value), record: { ...value, at: this.repo.now() } });
      while (pending.length > TreeRuntime.PENDING_DIAGNOSTICS) { pending.shift(); this.droppedDiagnostics = (this.droppedDiagnostics ?? 0) + 1; }
    }
  }
  async freezeSession(session) {
    const before = session.snapshotEvents();
    if (await this.host.sessions.flush(session) !== true) fail('NATIVE_NOT_DURABLE', 'Native originals must be flushed before tree processing');
    const reader = await this.host.sessionPersistence.open(session.id, 'read');
    try {
      const packet = await reader.read(), events = packet.events;
      if (!sameDurablePrefix(before, events)) fail('NATIVE_NOT_DURABLE', 'Native durable prefix disagrees with observation');
      this.logs.set(session.id, events); return events;
    } finally { await reader.close(); }
  }
  verifyEpisode(job) {
    const scope = { ...job.input.episodeScope, resolveSource: this.resolveSource, allow: this.episodes.allow };
    const ok = (kind, row, op = 'read') => this.episodes.core.authorize(this.repo, scope,
      { kind, op, id: row.id, version: row.version }).ok;
    return scope.nodeIds.every(id => ok('goal', { id })) &&
      scope.sources.every(r => ok('source',r)) && scope.candidates.every(r => ok('candidate',r)) &&
      (scope.checks ?? []).every(request => this.episodes.core.authorize(this.repo,scope,{ ...request,withRefs:scope.allow ? scope.sources.map(({id,version}) => ({id,version})) : [] }).ok) &&
      this.backgroundCanRun(job);
  }
  episodeOrigin(input,scope) {
    const turnId=[...new Set(scope.sources.map(src=>src.turnId).filter(Boolean))].at(-1);
    return {nodeIds:[input.turns?.[0]?.paths?.[0]?.at(-1) ?? scope.rootId],...(turnId?{turnId}:{})};
  }
  async invokeEpisode({ prompt, input, scope, key, taskId }) {
    this.shutdown.signal.throwIfAborted();
    const { resolveSource, allow, ...episodeScope } = scope;
    const turnIds = [...new Set(scope.sources.map(src => src.turnId).filter(Boolean))];
    const origin=this.episodeOrigin(input,scope),{nodeIds}=origin;
    const config = this.backgroundModelConfig('learning',origin);
    let existing = this.repo.get('tree_jobs',digest(['model_job','learning',key]));
    if (existing?.notSent && existing.status==='failed' && !existing.invocationIds.length) {
      key=digest([key,'confirmed-not-sent',this.repo.get('tree_episode_tasks',taskId)?.retries ?? 0]);
      existing=this.repo.get('tree_jobs',digest(['model_job','learning',key]));
    }
    if (this.repo.list('tree_jobs', j => j.trigger?.taskId === taskId &&
        (['submitted','unknown'].includes(j.status)||j.resultLost)).length) fail('RESULT_UNKNOWN','Resolve prior submission first');
    // Never reuse the failed provider invocation. Derive each successor from
    // its durable predecessor so restart and concurrent wakeups find the same job.
    const task = this.repo.get('tree_episode_tasks',taskId);
    if (task?.waitingFor && !existing) {
      const previous = this.jobs.get(task.waitingFor);
      const successor = this.repo.get('tree_jobs',digest(['model_job','learning',digest(['episode-overload',previous.id])]));
      if (successor?.status !== 'committed') fail('JOB_STALE','The paused request no longer matches this step');
    }
    let predecessor;
    while (existing?.status === 'failed' && existing.recovery) {
      if (this.jobs.now() < existing.recovery.retryAt) fail('OVERLOAD_WAIT','Provider cooldown active');
      if (existing.trigger.taskId !== taskId || digest(config) !== existing.modelConfigHash ||
          existing.input.instructions !== prompt || digest(input) !== digest(existing.input.payload) ||
          !this.verifyEpisode(existing) || !this.verifyEpisode({...existing,input:{...existing.input,episodeScope}}))
        fail('JOB_STALE','Episode authorization or frozen request changed');
      predecessor = existing;
      key = digest(['episode-overload', predecessor.id]);
      existing = this.repo.get('tree_jobs',digest(['model_job','learning',key]));
    }
    const retry = predecessor ? { retriesOverload:predecessor.id, overloadAttempt:predecessor.recovery.attempt } : {};
    const job = existing ?? this.jobs.enqueue({ role:'learning',key,nodeIds,config,revisionSet:{},
      trigger:{ kind:'episode',producerRole:'program',taskId,...origin,...retry },
      input:{ outputProtocol:'episode-v1',instructions:prompt,payload:input,episodeScope,
        scope:{ nodeIds },sources:scope.sources,knownItems:scope.candidates,allowedIds:{},
        turns:turnIds.map(turnId => ({ turnId })) } });
    if (!this.verifyEpisode({...job,input:{...job.input,episodeScope}}) || !this.verifyEpisode(job)) fail('JOB_STALE','Episode authorization changed');
    if (['submitted','unknown'].includes(job.status)) fail('RESULT_UNKNOWN','Awaiting durable episode result');
    const result = await this.owner.run(job.id,{ signal:this.shutdown.signal });
    if (result.status === 'unknown') fail('RESULT_UNKNOWN','Awaiting durable episode result');
    if (result.recovery) fail('OVERLOAD_WAIT','Provider cooldown active');
    if (result.status !== 'committed') fail(result.error?.code ?? 'EPISODE_FAILED','Episode request incomplete');
    return result.validatedResult;
  }
  async recover(timing = untimed) {
    // Read historical sources before checking a received job. No Agent is resumed.
    await timing.step('recover-read-sessions', async () => {
      const ids = new Set(this.repo.list('tree_turns').map(t => t.sessionId));
      for (const id of ids) {
        const live = this.host.sessions.get(id);
        if (live) await this.freezeSession(live);
        else { let reader; try { reader = await this.host.sessionPersistence.open(id, 'read'); this.logs.set(id, (await reader.read()).events); }
          catch (error) { if (error.name !== 'SessionPersistenceNotFoundError') throw error; this.logs.set(id, []); this.diagnostic('source_missing', error, { sessionId: id }); }
          finally { await reader?.close(); } }
      }
    });
    const recovered = await timing.step('recover-model-owner', () => this.owner.recover(job =>
      ['submitted', 'unknown'].includes(job.status) || !retiredConsolidation(job) &&
      (job.role !== 'learning' || ['episode-v1', CHECKPOINT_LEARNING].includes(job.input.outputProtocol)),
      { history: id => this.logs.get(id) }));
    timing.step('recover-cancel-prepared', () => {
      for (const job of this.repo.list('tree_jobs', row => row.role === 'answer_review' && ['queued', 'prepared'].includes(row.status)))
        this.jobs.transition(job.id, 'cancelled', { error: { code: 'ANSWER_REVIEW_INTERRUPTED', message: 'Turn interrupted before review submission' } });
      for (const job of this.repo.list('tree_jobs', j => j.role === 'verification' && !j.input.sourceRecheck &&
          j.input.outputProtocol !== REFLECTION_PROTOCOL && ['queued', 'prepared', 'result_received', 'validated'].includes(j.status))) {
        this.jobs.transition(job.id, 'stale', { error: { code: 'VERIFICATION_PROTOCOL_RETIRED', message: 'Earlier routine verification is retained as history' } });
      }
      for (const job of this.repo.list('tree_jobs', j => j.role === 'learning' &&
          !['episode-v1', CHECKPOINT_LEARNING].includes(j.input.outputProtocol) && ['queued', 'prepared', 'result_received', 'validated'].includes(j.status))) {
        this.jobs.transition(job.id, 'stale', { error: { code: 'LEARNING_PROTOCOL_RETIRED', message: 'Original learning evidence retained after the switch to checkpoints' } });
      }
      for (const job of this.repo.list('tree_jobs', j => retiredConsolidation(j) && ['queued', 'prepared', 'result_received', 'validated'].includes(j.status))) {
        this.jobs.transition(job.id, 'stale', { error: { code: 'CONSOLIDATION_PROTOCOL_RETIRED', message: 'Old consolidation proposals are retained as history' } });
      }
      for (const job of this.repo.list('tree_jobs', j => j.role === 'main' && j.status === 'prepared')) {
        // Native human sessions are never automatically resumed by this worker.
        // A prepared main has not crossed submit and cannot own a paid request.
        if (this.host.sessions.get(job.nativeSessionId)) continue;
        if (job.invocationIds.length) fail('JOB_CORRUPT', 'Prepared main unexpectedly owns an invocation');
        this.jobs.transition(job.id, 'cancelled', { error: { code: 'UNSENT_RESTART', message: 'Host restarted before main submission; original input retained, no automatic replay' } });
      }
    });
    timing.step('recover-settle-turns', () => {
      for (const turn of this.repo.list('tree_turns', t => !['settled', 'interrupted', 'failed'].includes(t.status))) {
        try { this.settleTurn(turn.id, { recovery: true }); } catch (error) { this.diagnostic('experience_recovery', error, { turnId: turn.id }); }
      }
    });
    this.episodes?.initialize();
    // Recovery may have found a late durable response or a complete failure
    // receipt. Only reopen its exact task, never infer success from a timeout.
    this.episodes?.reconcileRecovered(recovered ?? []);
    const replayStarted = performance.now();
    timing.step('recover-replay-committed', () => this.withReadScope(() => {
      // Only these jobs have afterCommit effects. Snapshot their ordered IDs
      // without materializing the entire history of model inputs and outputs.
      const ids = new Set();
      this.repo.list('tree_jobs', j => {
        if (j.status === 'committed' && !j.trigger?.nativeCompaction &&
            (j.role === 'script_writer' || j.role === 'learning' && j.input?.outputProtocol === CHECKPOINT_LEARNING ||
             j.role === 'verification' && j.input?.outputProtocol === REFLECTION_PROTOCOL)) ids.add(j.id);
        return false;
      });
      for (const id of ids) {
        const job = this.repo.get('tree_jobs', id);
        if (job && !retiredJob(job)) this.afterCommit(job);
      }
    }));
    this.diagnostic('recovery_timing', { code: 'RECOVERY_TIMING', message: 'Committed job recovery completed' }, { durationMs: Math.round(performance.now() - replayStarted) });
    timing.step('recover-kick', () => this.kick()); return recovered;
  }
  applyResult(result, context) {
    const { job } = context;
    if (job.role === 'answer_review') return { logicalTurnId: job.trigger.turnId, decision: result.decision };
    if (job.role === 'main') return { logicalTurnId: job.trigger.turnId, nativeTurn: job.trigger.nativeTurn };
    if (job.role === 'consolidation' && job.trigger.nativeCompaction) {
      if (result.broaden.length || result.retrospect.understandings.length || result.retrospect.methods.length) fail('COMPACTION_OUTPUT', 'Native compaction cannot modify tree learning');
      return { nativeCompaction: job.input.nativeCompaction.inputHash, summary: result.summary };
    }
    if (job.role === 'attribution') {
      const before = this.repo.list('tree_nodes'), receipt = this.attribution.applyResult(result, context);
      this.metrics.observeTree(receipt, before, { logicalTurnId: receipt.result.turnId }); return receipt;
    }
    if (job.role === 'learning' && job.input.outputProtocol === 'episode-v1') return { taskId:job.trigger.taskId };
    if (job.role === 'learning' && job.input.outputProtocol !== CHECKPOINT_LEARNING)
      fail('JOB_STALE', 'Legacy learning output is retained for review after upgrading');
    if (retiredConsolidation(job)) fail('JOB_STALE', 'Legacy consolidation output is retained as history');
    const services = { learning: this.learning, consolidation: this.induction, verification: job.input.outputProtocol === REFLECTION_PROTOCOL ? this.signalReflection : this.verification, script_writer: this.writers };
    return services[job.role].applyResult(result, context);
  }
  async answerReviewModelConfig(agent, main, model, signal) {
    const selection = model && this.nativeModels ? await captureNativeSelection(this.host, agent, model, signal) :
      model ? { ...main.modelConfig, ...model } : main.modelConfig;
    const plan = this.nativeModels && this.host.get('arcfoldChatGPTPlan');
    const selected = plan ? plan.reviewSelection(main.modelConfig, selection) : selection;
    return this.modelConfig('answer_review', agent, selected);
  }
  mainJob(sessionId, nativeTurn) { return this.repo.list('tree_jobs', j => j.role === 'main' && j.trigger.nativeSessionId === sessionId && j.trigger.nativeTurn === nativeTurn)[0]; }
  verifyMainInput(job, request, { recordFailure = true } = {}) {
    const agent = this.mainAgents.get(request.sessionId), scope = this.builder.scope(request.sessionId), turn = this.repo.get('tree_turns', job.trigger.turnId);
    const mounted = this.builder.mounted.get(request.sessionId);
    const reject = (reason, snapshotKey = null) => {
      const messages = {
        scope: '当前目标范围尚未就绪，本轮未发送。请等目标切换完成后重新发送原话。',
        turn: '当前对话回合已变化，本轮未发送。请在当前回合重新发送原话。',
        assignment: '本轮所属目标已变化，本轮未发送。请确认目标后重新发送原话。',
        user_message: '本轮用户原话缺失或内容已变化，本轮未发送。请重新发送原话。',
        context_messages: '本轮目标背景缺失或内容已变化，本轮未发送。请重新发送原话。',
        snapshot: '目标背景在发送前又有更新，本轮未发送。请点继续以重新准备。',
        snapshot_unavailable: '当前目标背景暂时无法核对，本轮未发送。请确认目标后重新发送原话。',
      };
      const result = { ok: false, reason, message: messages[reason], sessionId: request.sessionId, jobId: job.id,
        turnId: job.trigger.turnId, nativeTurn: job.trigger.nativeTurn,
        mountedSnapshotKey: mounted?.snapshotKey ?? null, currentSnapshotKey: snapshotKey };
      if (recordFailure) this.diagnostic('main_input_guard', { code: 'MAIN_INPUT_GUARD', message: result.message }, result);
      return result;
    };
    if (!agent || job.role !== 'main' || scope?.phase !== 'active') return reject('scope');
    if (job.trigger.nativeSessionId !== request.sessionId || scope.turnId !== turn?.id ||
      agent.session.snapshotEvents().findLast(e => e.type === 'turn/start')?.data.turn !== job.trigger.nativeTurn) return reject('turn');
    if (turn.assignmentRevision !== job.input.assignmentRevision || scope.assignmentRevision !== turn.assignmentRevision) return reject('assignment');
    if (!job.input.sources.every(source => request.messages.some(m => m.source?.kind === 'user' && m.id === source.ref.messageId && canonicalJson(m.content) === canonicalJson(source.content)))) return reject('user_message');
    // Check the prepared messages before considering a refresh. A changed
    // snapshot must never excuse a modified or missing trusted message.
    if (!mounted || canonicalJson(request.messages.filter(m => m.source?.kind === 'arcfold/tree-context')) !== canonicalJson(mounted.messages)) return reject('context_messages');
    let snapshot;
    try { snapshot = this.builder.capture(request.sessionId); }
    catch { return reject('snapshot_unavailable'); }
    return mounted.snapshotKey === snapshot.key ? true : reject('snapshot', snapshot.key);
  }
  hooks(sessionId) {
    const agent = this.mainAgents.get(sessionId); if (!agent) fail('MAIN_REQUIRED', 'Only an attached native main session has hook authority');
    return new HookService({ repository: this.repo, readScope: id => this.builder.scope(id), resolveSource: this.resolveSource, workspace: this.host.workingDirectory.get(agent.session) });
  }
  async prepare(payload, decision) {
    if (decision.kind === 'reject') return decision;
    const { agent, turn: nativeTurn, signal } = payload, sessionId = agent.session.id;
    const continuation = !decision.messages.length;
    if (continuation && this.mainJob(sessionId, nativeTurn)?.status !== 'submitted') return decision;
    signal.throwIfAborted();
    if (!continuation) {
      this.answerReview.beginTurn(sessionId, nativeTurn);
      await this.settlements.get(sessionId);
    }
    const combined = AbortSignal.any([signal, this.shutdown.signal]), slot = await this.requestSlots.acquire(combined);
    let release;
    try { release = await this.admissions.acquire(combined); }
    catch (error) { slot(); throw error; }
    this.mainAdmissions.set(sessionId, { release, slot });
    // A tool result starts another model step with no new inbox messages.
    // Serialize its projection and dispatch too, without redoing attribution,
    // hooks, snapshots, or any tool. The stream/turn-end handlers release it.
    if (continuation) return decision;
    try { return await this.prepareAdmitted(payload, decision); }
    catch (error) { this.releaseMain(sessionId); throw error; }
  }
  // Capture this admission only. A cancelled or late send must never release a later step.
  whenMainSent(sessionId) {
    const entry = this.mainAdmissions.get(sessionId);
    return () => {
      if (entry && this.mainAdmissions.get(sessionId) === entry && !entry.prepared) this.releaseMain(sessionId, true);
    };
  }
  releaseMain(sessionId, preparationOnly = false) {
    const entry = this.mainAdmissions.get(sessionId); if (!entry) return;
    entry.prepared = true;
    entry.release();
    if (!preparationOnly) { entry.slot(); this.mainAdmissions.delete(sessionId); }
  }
  recoverFailedMain(sessionId, nativeTurn, events) {
    // Settlement can itself fail under a write lock. Only a flushed error
    // ending for this exact older turn permits releasing its ownership.
    for (const job of this.repo.list('tree_jobs', j => j.role === 'main' && j.status === 'submitted' &&
      j.nativeSessionId === sessionId && j.trigger.nativeSessionId === sessionId && j.trigger.nativeTurn < nativeTurn)) {
      const turn = job.trigger.nativeTurn;
      const start = events.find(e => e.type === 'turn/start' && e.data.turn === turn);
      const end = start && events.find(e => e.type === 'turn/end' && e.seq > start.seq && e.data.turn === turn);
      if (end?.data.reason?.kind !== 'error') fail('MAIN_RESULT_UNKNOWN', '上一轮尚未核实结束，暂不能开始新一轮。');
      try { this.owner.consume(job.id, events); }
      catch (error) {
        if (error.code !== 'RESULT_UNKNOWN' || this.jobs.get(job.id).status !== 'submitted') throw error;
        this.jobs.transition(job.id, 'unknown', { error: { code: error.code, message: error.message } });
      }
    }
  }
  async prepareAdmitted(payload, decision) {
    const { agent, turn: nativeTurn, signal } = payload, sessionId = agent.session.id;
    signal.throwIfAborted();
    const events = await this.freezeSession(agent.session);
    if (decision.messages.length) this.recoverFailedMain(sessionId, nativeTurn, events);
    if (this.nativeModels) payload = { ...payload, modelSelection: this.mainJob(sessionId, nativeTurn)?.modelConfig
      ?? await captureNativeSelection(this.host, agent, payload.modelSelection, signal) };
    if (this.nativeModels) await this.host.get('arcfoldChatGPTPlan')?.beforeTurn?.(agent, payload.modelSelection, signal);
    let turn = this.attribution.existing(sessionId, nativeTurn), fresh = !turn;
    if (fresh) {
      if (!decision.messages.some(m => m.source?.kind === 'user')) { this.releaseMain(sessionId); return { kind: 'reject' }; }
      this.consumeBranchContinuation(sessionId, nativeTurn, decision.messages);
      if (this.attribution.capacity(sessionId).blocked) {
        this.deferForBranch(sessionId, nativeTurn, decision.messages);
        this.releaseMain(sessionId); return { kind: 'reject' };
      }
      const workspace = this.host.workingDirectory.get(agent.session), resources = this.resourcesFor(workspace);
      let snapshot;
      try { snapshot = await resources.snapshots.capture({ requestId: digest(['main-snapshot', sessionId, nativeTurn]), reason: 'main_turn', signal }); }
      catch (error) { this.diagnostic('snapshot_unavailable', error, { sessionId, nativeTurn }); }
      turn = await this.attribution.attribute({ sessionId, nativeTurn, messages: decision.messages, signal, agent, modelSelection: payload.modelSelection });
      if (!turn) { this.releaseMain(sessionId); return { kind: 'reject' }; }
      if (snapshot) bindTurnSnapshot(this.repo, snapshot.id, turn.id);
    }
    const hooks = this.hooks(sessionId), contextMessages = [];
    const add = result => { const value = hooks.message(result); if (value) contextMessages.push(this.createUserMessage(value)); };
    const scope = await this.builder.activate(sessionId, turn.id, { cancelPrevious: async leaving => {
      for (const event of leaving.leaveEvents) {
        // An explicit owner undo may remove the old target after its turn.
        // Its hooks are no longer eligible; still cancel the old session below.
        const node = this.repo.get('tree_nodes', event.nodeId);
        if (node && !node.deleted) add(hooks.evaluate({ sessionId, moment: 'node_leave', nodeId: event.nodeId, eventKey: `${leaving.token}:leave:${event.nodeId}`, fields: {}, fileEffects: 'unknown', signal }));
      }
      this.resourcesFor(this.host.workingDirectory.get(agent.session)).cancelSession?.(sessionId);
    } });
    if (fresh) {
      if (this.episodes && scope.leaveEvents?.length) {
        this.episodes.boundary('switch',scope.leaveEvents.map(e => e.nodeId));
        this.kick();
      }
      for (const event of scope.enterEvents) add(hooks.evaluate({ sessionId, moment: 'node_enter', nodeId: event.nodeId, eventKey: `${scope.token}:enter:${event.nodeId}`, fields: { nodeId: event.nodeId, nodeName: this.repo.get('tree_nodes', event.nodeId).name }, signal }));
      add(hooks.evaluate({ sessionId, moment: 'user_message', eventKey: `${turn.id}:human`, fields: { userMessage: this.sources.claimed(sessionId, decision.messages).map(s => s.text).join('\n') }, origin: 'user', signal }));
    }
    let job = this.mainJob(sessionId, nativeTurn);
    if (!job) {
      const sources = turn.userSourceRefs.map(this.resolveSource), context = this.builder.build(turn.nodeIds), rows = this.builder.activeItems(context.ancestorPaths.flat(), { includeFacts: true });
      job = this.jobs.enqueue({ role: 'main', key: turn.id, nodeIds: turn.nodeIds, revisionSet: {}, config: this.modelConfig('main', agent, payload.modelSelection),
        trigger: { kind: 'user_turn', producerRole: 'user', origin: 'user', nativeSessionId: sessionId, nativeTurn, turnId: turn.id },
        input: { scope: { nodeIds: turn.nodeIds, ancestorPaths: context.ancestorPaths, treeRevision: context.treeRevision }, sources, knownItems: rows.map(itemInput), assignmentRevision: turn.assignmentRevision,
          allowedIds: { nodeIds: context.ancestorPaths.flat(), subjectIds: rows.map(r => r.item.id), fileIds: [] }, changeReceipts: [] } });
      this.jobs.prepare(job.id); job = this.jobs.submit(job.id);
    }
    if (job.status !== 'submitted') fail('MAIN_RESULT_UNKNOWN', 'This native turn already has a result or unresolved attempt; do not resend');
    return { ...decision, messages: [...decision.messages, ...contextMessages] };
  }
  saveBranchPending(value, requestId) {
    return this.repo.command('recordAttributionPending', { requestId, expected: {}, input: value }, program, () => {
      const meta = this.repo.meta(); this.repo.save('tree_meta', { ...meta, attributionPending: { ...meta.attributionPending, [value.id]: value } }, meta.revision); return value;
    }).result;
  }
  deferForBranch(sessionId, nativeTurn, messages) {
    const sources = this.sources.claimed(sessionId, messages), id = digest(['attribution-pending', sessionId, nativeTurn]);
    if (!sources.length) fail('PROGRAM_NOT_USER', 'Only an original human input can wait for branch selection');
    const old = this.repo.meta().attributionPending?.[id]; if (old) return old;
    return this.saveBranchPending({ id, sessionId, nativeTurn, sourceRefs: sources.map(s => s.ref), state: 'waiting', revision: 1,
      preview: sources.map(s => s.text).join('\n').slice(0, 2000), at: this.repo.now() }, id);
  }
  consumeBranchContinuation(sessionId, nativeTurn, messages) {
    const ids = new Set(messages.filter(m => m.source?.kind === 'user').map(m => m.id));
    for (const pending of Object.values(this.repo.meta().attributionPending ?? {})) {
      if (pending.sessionId !== sessionId || !['dispatch_intent', 'queued'].includes(pending.state) || !pending.sourceRefs.every(r => ids.has(r.messageId))) continue;
      this.saveBranchPending({ ...pending, state: 'consumed', revision: pending.revision + 1, resumedNativeTurn: nativeTurn }, digest(['consume-branch', pending.id, nativeTurn]));
    }
  }
  async selectBranch(payload, context, requestId) {
    const { sessionId, signal, actor } = context, agent = this.mainAgents.get(sessionId);
    if (!agent || agent.status !== 'idle') fail('SESSION_BUSY', '请等当前对话结束，再选择目标范围。');
    await this.settlements.get(sessionId);
    const release = await this.admissions.acquire(AbortSignal.any([signal, this.shutdown.signal]));
    try {
      signal.throwIfAborted();
      await this.freezeSession(agent.session);
      if (agent.status !== 'idle') fail('SESSION_BUSY', '对话状态已变化，请刷新后再选择。');
      const selection = this.attribution.selection(sessionId), meta = this.repo.meta();
      if (meta.treeRevision !== payload.expectedTreeRevision || selection.revision !== payload.expectedSelectionRevision) fail('REVISION_CONFLICT', '目标或范围已变化，请刷新后选择。');
      if (payload.nodeId !== null) {
        const node = this.repo.get('tree_nodes', payload.nodeId);
        if (!node || node.deleted) fail('NODE_NOT_FOUND', '选定的目标已不存在。');
        const count = this.attribution.candidateNodes(this.repo.now(), node.id).length;
        if (count > 2000) fail('CANDIDATE_CAPACITY', `这支仍有${count}个候选，超过2000个；请再选择下一级目标。`);
      } else if (payload.pendingId && this.attribution.candidateNodes().length > 2000) fail('CANDIDATE_CAPACITY', '整棵树超量，请选定一支后再继续。');
      let pending, messages;
      if (payload.pendingId) {
        pending = meta.attributionPending?.[payload.pendingId];
        if (!pending || pending.sessionId !== sessionId || pending.state !== 'waiting') fail('CONTINUATION_UNAVAILABLE', '这条消息已经继续或发送结果待核对，不能重复发送。');
        if (this.mainJob(sessionId, pending.nativeTurn) || this.attribution.existing(sessionId, pending.nativeTurn)) fail('CONTINUATION_UNAVAILABLE', '这轮已进入执行，不能从范围选择入口重发。');
        const events = this.sources.events(sessionId);
        messages = pending.sourceRefs.map(ref => {
          const source = this.sources.resolve(ref), event = events[ref.seq], message = event?.data.inserted?.find(m => m.id === ref.messageId);
          if (!source || source.origin !== 'user' || !message || events.some(e => e.type === 'user/message' && e.data.id === ref.messageId)) fail('CONTINUATION_UNAVAILABLE', '原话已经处理或原件无法核对，不能重发。');
          return message;
        });
        if (agent.inbox.hasPending) fail('SESSION_BUSY', '还有待处理的输入，请先核对当前对话。');
      }
      this.repo.command('selectAttributionBranch', { requestId, expected: {}, input: { sessionId, ...payload } }, actor, () => {
        const current = this.repo.meta();
        const next = { nodeId: payload.nodeId, revision: selection.revision + 1, at: this.repo.now(), requestId };
        // Persist the intent before touching DSH's inbox. An interrupted intent
        // is visible and is never automatically replayed.
        this.repo.save('tree_meta', { ...current, attributionSelections: { ...current.attributionSelections, [sessionId]: next },
          ...(pending ? { attributionPending: { ...current.attributionPending, [pending.id]: { ...pending, state: 'dispatch_intent', revision: pending.revision + 1, continuationRequestId: requestId } } } : {}) }, current.revision);
        return next;
      });
      if (pending) {
        // These are the same durable human messages, not fabricated follow-ups.
        // Queue the full batch in one native step; only the last append wakes it.
        messages.forEach((message, index) => agent.send(message, 'next-step', index === messages.length - 1));
        await this.freezeSession(agent.session);
        const current = this.repo.meta().attributionPending[pending.id];
        this.saveBranchPending({ ...current, state: 'queued', revision: current.revision + 1 }, digest(['queue-branch', requestId]));
      }
      return { selection: this.attribution.selection(sessionId), continued: pending?.id ?? null };
    } finally { release(); }
  }
  mountMain(ctx, agent) {
    const sessionId = agent.session.id; this.mainAgents.set(sessionId, agent);
    if (this.nativeModels) ctx.effect(() => bindNativeTurnSelection(agent, this.host.get('arcfoldChatGPTPlan')?.checkSwitch), 'keep the originating model until the native turn ends');
    this.owner.attachMain(ctx);
    mountHookContext(ctx, { service: this.hooks(sessionId), sessionId, createUserMessage: this.createUserMessage });
    mountTreeContext(ctx, { builder: this.builder, sessionId, createUserMessage: this.createUserMessage,
      checkRefresh: request => {
        const result = this.verifyMainInput(this.owner.jobFor(sessionId), request, { recordFailure: false });
        if (result === true) return;
        if (result.reason === 'snapshot') {
          this.diagnostic('main_input_refresh', { code: 'MAIN_INPUT_REFRESH', message: '发送前刷新已变化的目标背景。' }, result);
          return;
        }
        this.diagnostic('main_input_guard', { code: 'MAIN_INPUT_GUARD', message: result.message }, result);
        throw new LlmError(result.message, 'MAIN_INPUT_GUARD');
      } });
    // Prepare wraps the downstream host decision. It only admits accepted human
    // input; subsequent tool/program steps reuse the existing logical turn.
    ctx.on('agent/pre-step', async (payload, next) => this.prepare(payload, await next()));
    ctx.on('llm/stream', (request, next) => {
      if (request.sessionId !== sessionId || this.answerReview.isRewrite(request)) return next();
      const runtime = this;
      return (async function* () {
        const job = runtime.owner.jobFor(sessionId), invocation = runtime.repo.list('tree_invocations', i => i.jobId === job.id).at(-1);
        if (!invocation) fail('INVOCATION_GUARD', 'Native main must be admitted before exposure');
        runtime.builder.expose(sessionId, invocation.id, invocation.stepStartSeq);
        const admission = runtime.mainAdmissions.get(sessionId);
        try {
          for await (const chunk of next()) {
            if (admission && !admission.prepared) {
              const receipt = runtime.owner.ledgerLookup(invocation.ledgerRequestId);
              if (receipt?.dispatchedAt || runtime.nativeModels && receipt?.startedAt) runtime.releaseMain(sessionId, true);
            }
            yield chunk;
          }
        } finally { runtime.releaseMain(sessionId); }
      })();
    });
    mountTreeTools(ctx, this);
    this.mountToolHooks(ctx, agent);
    ctx.on('agent/turn-stopping', payload => this.stopping(payload));
    ctx.effect(() => () => { this.mainAgents.delete(sessionId); this.answerReview.detach(sessionId); this.resourcesFor(this.host.workingDirectory.get(agent.session)).cancelSession?.(sessionId); }, 'release tree main adapter');
  }
  toolFields(exec) {
    const fields = { toolName: exec.name };
    if (exec.name === 'bash' && typeof exec.arguments.command === 'string') fields.command = exec.arguments.command;
    if (['read', 'write', 'edit'].includes(exec.name) && typeof exec.arguments.file_path === 'string') fields.filePath = exec.arguments.file_path;
    return fields;
  }
  turnEffects(agent) {
    const events = agent.session.snapshotEvents(), start = events.findLast(e => e.type === 'turn/start');
    const calls = events.filter(e => e.type === 'tool/call' && e.seq > (start?.seq ?? -1)), files = [];
    const readOnly = new Set(['read', 'glob', 'grep', 'ask_user', 'todo', 'web_fetch', 'arcfold_read_item', 'arcfold_read_method', 'arcfold_read_history', 'arcfold_mark_complete', 'arcfold_request_script']);
    let complete = true;
    for (const call of calls) {
      if (readOnly.has(call.data.name)) continue;
      const result = events.find(e => e.type === 'tool/result' && e.data.message?.toolCallId === call.data.callId);
      if (['write', 'edit'].includes(call.data.name) && result && !result.data.message.isError) {
        try { files.push(JSON.parse(call.data.arguments).file_path); } catch { complete = false; }
      } else complete = false;
    }
    return { fields: { earlierToolsInTurn: calls.map(e => e.data.name), earlierFilesInTurn: [...new Set(files.filter(p => typeof p === 'string'))] }, fileEffects: complete ? 'complete' : 'unknown' };
  }
  mountToolHooks(ctx, agent) {
    const hooks = this.hooks(agent.session.id), pending = new Map();
    ctx.on('tools/pre-execute', async (exec, next) => {
      const base = await next(); if (!['allow', 'ask'].includes(base.kind)) return base;
      await nativeTreeCall(ctx, this, exec);
      const effects = this.turnEffects(agent);
      // Exclude this pending call from the "earlier" projection.
      effects.fields.earlierToolsInTurn = effects.fields.earlierToolsInTurn.slice(0, -1);
      const result = hooks.evaluate({ sessionId: agent.session.id, moment: 'before_tool', eventKey: exec.callId, fields: { ...this.toolFields(exec), ...effects.fields }, fileEffects: effects.fileEffects, signal: exec.signal });
      pending.set(exec.callId, result);
      if (result.decision === 'deny') return { kind: 'deny', reason: '当前方法要求阻止这次工具操作。', info: { code: 'TREE_HOOK_DENIED' } };
      if (result.decision === 'ask') return { kind: 'ask', reason: '当前方法要求本次操作先经用户确认。' };
      return base;
    });
    ctx.tools.guard(exec => {
      const result = pending.get(exec.callId); if (!result) return '当前工具调用没有完成目标范围检查。';
      try { exec.signal.throwIfAborted(); hooks.assertCurrent(result.snapshot); if (result.decision === 'deny') return '当前方法拒绝这次工具操作。'; }
      catch { return '目标范围或方法已改变，本次工具操作没有执行。'; }
    });
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const base = await next(), before = pending.get(exec.callId);
      if (!before || exec.signal.aborted) return base;
      const after = hooks.evaluate({ sessionId: agent.session.id, moment: 'after_tool', eventKey: exec.callId,
        fields: { ...this.toolFields(exec), isError: result.isError, output: result.content.filter(b => b.type === 'text').map(b => b.text).join('\n') }, signal: exec.signal });
      const contexts = [before, after].map(value => hooks.message(value)).filter(Boolean).map(value => this.createUserMessage(value));
      return contexts.length ? { ...base, additionalContexts: [...(base.additionalContexts ?? []), ...contexts] } : base;
    });
    ctx.on('tools/result', exec => { pending.delete(exec.callId); });
  }
  async stopping({ agent, turn, signal }) {
    signal.throwIfAborted();
    const sessionId = agent.session.id, hooks = this.hooks(sessionId), events = agent.session.snapshotEvents(), start = events.findLast(e => e.type === 'turn/start').seq;
    const own = events.filter(e => e.seq > start), effects = this.turnEffects(agent), fields = { toolsCalled: own.filter(e => e.type === 'tool/call').map(e => e.data.name), ...effects.fields, filesWritten: effects.fields.earlierFilesInTurn };
    const result = hooks.evaluate({ sessionId, moment: 'turn_end', eventKey: `${turn}:${events.at(-1).seq}`, fields, fileEffects: effects.fileEffects, signal });
    // A new human inbox entry invalidates a continuation, even when it arrived
    // during the final provider response instead of cancelling that response.
    if (!result.continuation || [...agent.inbox.nextTurn, ...agent.inbox.nextStep].some(m => m.source?.kind === 'user')) return;
    const message = this.createUserMessage(hooks.message(result));
    if (hooks.claimContinuation(result, message.id, signal).claimed) agent.steer(message);
  }
  observe(session, event) {
    if (this.closed || !this.mainAgents.has(session.id)) return;
    if (event.type === 'turn/start') this.episodes?.activity(session.id,true);
    if (event.type === 'tool/result' && this.episodes && !this.episodes.active.has(session.id)) {
      const pending = this.settlements.get(session.id) ?? Promise.resolve();
      const save = pending.then(async () => {
        await this.freezeSession(session);
        const source = this.sources.project(session.id,event);
        if (source) this.episodes.late(session.id,source);
      }).catch(error => this.diagnostic('episode_late',error));
      this.settlements.set(session.id,save);
      return save;
    }
    if (event.type !== 'turn/end') return;
    this.episodes?.activity(session.id,false);
    this.scheduleIdle();
    this.releaseMain(session.id);
    this.answerReview.endTurn(session.id);
    const previous = this.settlements.get(session.id) ?? Promise.resolve();
    const promise = previous.catch(() => {}).then(async () => {
      const release = await this.admissions.acquire(this.shutdown.signal);
      try {
      await this.freezeSession(session); const turn = this.attribution.existing(session.id, event.data.turn); if (!turn) return;
      const job = this.mainJob(session.id, event.data.turn);
      if (job && !done.has(job.status)) {
        try { this.owner.consume(job.id, this.logs.get(session.id)); }
        catch (error) { if (this.jobs.get(job.id).status === 'submitted') this.jobs.transition(job.id, 'unknown', { error: { code: error.code ?? 'HOST_ERROR', message: error.message } }); this.diagnostic('main_settlement', error, { jobId: job.id }); }
      }
      // A failed revision must not block settlement or this turn's learning.
      try { this.applyGoalRevisions(turn.id, job); } catch (error) { this.diagnostic('goal_revision_apply', error, { turnId: turn.id }); }
      this.settleTurn(turn.id);
      if (this.episodes) {
        const settled = this.repo.get('tree_turns',turn.id);
        this.episodes.record(settled);
        if (settled.directCompletions?.length) this.episodes.boundary('complete',settled.directCompletions);
      }
      this.kick();
      } finally { release(); }
    }).catch(error => this.diagnostic('turn_settlement', error, { sessionId: session.id, nativeTurn: event.data.turn }));
    this.settlements.set(session.id, promise); return promise;
  }
  // Main no longer has a goal tool (092). Turns recorded before that may still
  // hold pending revisions; they are applied as before.
  // Applies main's structural goal revisions once its turn has ended, before
  // settlement queues learning, so this turn's learning lands on the revised
  // goal and the next attribution starts there. Also records whether the final
  // reply told the user about each revision, which the reply must do.
  applyGoalRevisions(turnId, job) {
    const turn = this.repo.get('tree_turns', turnId), revisions = turn?.goalRevisions ?? [];
    if (!revisions.length || revisions.every(r => r.announced !== undefined)) return null;
    const mainCommitted = job?.role === 'main' && this.jobs.get(job.id).status === 'committed', actor = { kind: 'model', role: 'main', id: job?.id ?? 'main' };
    const tree = new TreeService({ repository: this.repo, resolveSource: this.resolveSource, context: () => ({ actor, nodeIds: turn.nodeIds }) });
    const before = this.repo.list('tree_nodes');
    const receipt = tree.applyGoalRevisions({ requestId: digest(['apply-goal-revisions', turnId]), expected: { [`tree_turns:${turnId}`]: turn.revision }, input: { turnId, mainCommitted } });
    this.metrics.observeTree(receipt, before, { logicalTurnId: turnId });
    let reply = '';
    try { reply = this.sources.turn(turn.sessionId, turn.nativeTurn).sources.filter(s => s.role === 'assistant' || s.origin === 'model').map(s => s.text).at(-1) ?? ''; }
    catch (error) { this.diagnostic('goal_revision_reply', error, { turnId }); }
    const current = this.repo.get('tree_turns', turnId);
    // A move is told by naming where the goal went.
    const named = r => r.op === 'switch' ? this.repo.get('tree_nodes', r.nodeId)?.name : r.op === 'move' ? this.repo.get('tree_nodes', r.parentId)?.name : r.name;
    const goalRevisions = current.goalRevisions.map(r => ({ ...r, announced: Boolean(named(r) && reply.includes(named(r))) }));
    for (const r of goalRevisions.filter(r => !r.announced && r.state !== 'dropped')) this.diagnostic('goal_revision_unannounced', Object.assign(new Error('The reply did not tell the user about a goal revision'), { code: 'GOAL_REVISION_UNANNOUNCED' }), { turnId, revisionId: r.id });
    this.repo.command('recordGoalRevisionAnnouncement', { requestId: digest(['goal-revision-announcement', turnId]), expected: { [`tree_turns:${turnId}`]: current.revision }, input: { turnId } }, program, () => {
      this.repo.save('tree_turns', { ...current, goalRevisions }, current.revision); return { turnId, unannounced: goalRevisions.filter(r => !r.announced).map(r => r.id) };
    });
    return receipt;
  }
  settleTurn(turnId, { recovery = false } = {}) {
    const turn = this.repo.get('tree_turns', turnId), events = this.sources.events(turn.sessionId);
    const start = events.find(e => e.type === 'turn/start' && e.data.turn === turn.nativeTurn), end = start && events.find(e => e.type === 'turn/end' && e.seq > start.seq && e.data.turn === turn.nativeTurn);
    const committedUser = end && events.some(e => e.type === 'user/message' && e.data.source?.kind === 'user' && e.seq > start.seq && e.seq < end.seq);
    if (!end && recovery && !this.host.sessions.get(turn.sessionId)) {
      if (!start || !turn.userSourceRefs.length || turn.userSourceRefs.some(ref => this.resolveSource(ref)?.origin !== 'user')) fail('SOURCE_CHANGED', 'Unfinished recovered turn has no durable original');
      const own = events.filter(e => e.seq >= start.seq), hash = digest(own);
      return this.repo.command('recordInterruptedTreeRecovery', { requestId: digest(['recovered-interruption', turnId]), expected: {}, input: { turnId, hash } }, program, () => {
        const current = this.repo.get('tree_turns', turnId), refs = [...turn.userSourceRefs, ...own.map(e => this.sources.project(turn.sessionId, e)).filter(s => s && s.role !== 'user').map(s => s.ref)];
        this.repo.save('tree_turns', { ...current, status: 'interrupted', settledAt: this.repo.now(), experienceRefs: refs, experienceHash: hash, nativeEndSeq: null,
          recoveryEvidence: { reason: 'host_restart_without_durable_end', throughSeq: own.at(-1)?.seq, hash }, nativeEndReason: null }, current.revision);
        return { turnId, status: 'interrupted', learningIntents: [], nativeEndMissing: true };
      });
    }
    if (!end || committedUser || end.data.reason?.kind === 'completed') return this.experience.settle(turnId);
    // A cancellation/error during attribution can precede the native input
    // commit. Keep the genuine durable inbox reference, never invent a user
    // message or schedule learning for a conversation that did not run.
    if (!turn.userSourceRefs.length || turn.userSourceRefs.some(ref => this.resolveSource(ref)?.origin !== 'user')) fail('SOURCE_CHANGED', 'Interrupted input lost its durable original');
    const own = events.filter(e => e.seq >= start.seq && e.seq <= end.seq), hash = digest(own), status = end.data.reason.kind === 'error' ? 'failed' : 'interrupted';
    return this.repo.command('settleInterruptedTreeAdmission', { requestId: digest(['interrupted-admission', turnId]), expected: {}, input: { turnId, hash, endSeq: end.seq } }, program, () => {
      const current = this.repo.get('tree_turns', turnId);
      this.repo.save('tree_turns', { ...current, status, settledAt: this.repo.now(), experienceRefs: turn.userSourceRefs, experienceHash: hash, nativeEndSeq: end.seq, nativeEndReason: end.data.reason, inputCommitted: false }, current.revision);
      return { turnId, status, inputCommitted: false, learningIntents: [] };
    });
  }
  afterCommit(job) {
    if (job?.status !== 'committed') return;
    if (job.trigger.nativeCompaction) return;
    if (job.role === 'script_writer') this.writers.activateReady(job.input.binding.methodId, job.input.binding.draftVersion);
    if (job.role === 'learning' && job.input.outputProtocol === CHECKPOINT_LEARNING ||
        job.role === 'verification' && job.input.outputProtocol === REFLECTION_PROTOCOL) {
      for (const nodeId of job.nodeIds) {
        try { this.signalReflection.enqueue(nodeId); }
        catch (error) { this.diagnostic('signal_reflection', error, { nodeId, jobId: job.id }); }
      }
    }
  }
  async summarizeNative(input, agent, signal) {
    signal?.throwIfAborted();
    if (this.mainAgents.get(agent.session.id) !== agent) fail('COMPACTION_OWNER', 'Only an attached main may compact its native history');
    await this.freezeSession(agent.session); await this.settlements.get(agent.session.id); signal?.throwIfAborted();
    const start = agent.session.snapshotEvents().findLast(e => e.type === 'compaction/start');
    if (!start) fail('COMPACTION_OWNER', 'Native compaction transaction required');
    const goals = new Set(this.repo.list('tree_turns', turn => turn.sessionId === agent.session.id && ['settled','failed','interrupted'].includes(turn.status)).flatMap(turn => turn.nodeIds));
    if (this.episodes) {
      this.episodes.boundary('compact',[...goals]);
      this.kick();
    } else for (const nodeId of goals) {
      const node = this.repo.get('tree_nodes', nodeId);
      if (!node || node.deleted) continue;
      try { this.learning.requestCompaction(nodeId); }
      catch (error) { this.diagnostic('learning_checkpoint', error, { nodeId, reason: 'compaction' }); }
    }
    const messages = input.messages.filter(m => m.role !== 'system' && (['assistant', 'tool'].includes(m.role) || m.source?.kind === 'user' || m.source?.kind === 'compact-checkpoint'));
    const messageIds = new Set(messages.map(m => m.id)), toolIds = new Set(messages.flatMap(m => (m.content ?? []).filter(b => b.type === 'tool-call').map(b => b.id)));
    const sources = this.logs.get(agent.session.id).filter(e => messageIds.has(e.type === 'user/message' ? e.data.id : e.data.message?.id) || e.type === 'tool/call' && toolIds.has(e.data.callId))
      .map(e => this.sources.project(agent.session.id, e)).filter(Boolean);
    const previous = messages.filter(m => m.source?.kind === 'compact-checkpoint');
    const scope = this.builder.scope(agent.session.id), nodeIds = scope?.nodeIds ?? [this.repo.rootId()];
    const key = digest(['native-compaction', agent.session.id, start.data.compactionId]), existing = this.repo.get('tree_jobs', digest(['model_job', 'consolidation', key]));
    const selection = this.nativeModels ? await captureNativeSelection(this.host, agent, agent.model.current(), signal) : undefined;
    const job = existing ?? this.jobs.enqueue({ role: 'consolidation', key, nodeIds, revisionSet: {}, config: this.backgroundModelConfig('consolidation', { agent, selection, nativeCompaction: true }),
      trigger: { kind: 'threshold', reason: 'threshold', nativeCompaction: true },
      input: { scope: { nodeIds, ancestorPaths: nodeIds.map(id => this.repo.ancestors(id).map(n => n.id)), treeRevision: this.repo.meta().treeRevision }, sources, knownItems: [], changeReceipts: [],
        allowedIds: { nodeIds, subjectIds: [], fileIds: [] }, nativeCompaction: { sessionId: agent.session.id, inputHash: digest(input), previous,
          instruction: '只压缩给定原文与先前安全检查点，保留用户决定、助手建议的区别及工具结果。不要加入节点理解、方法或程序注入文字。必须区分用户要求、条件成立、执行动作、执行回执。仅凭条件成立不可断言动作已经执行或状态已经改变。若无执行证据，在摘要各处均要将要求写为应当做什么，明确实际是否执行未知。不得将助手确认收到当成完成。' } } });
    const cancel = () => this.owner.handles.get(job.id)?.agent.cancel({ kind: 'user', message: 'Main compaction cancelled' }, { keepInbox: false });
    signal?.addEventListener('abort', cancel, { once: true });
    let completed;
    try { signal?.throwIfAborted(); completed = await this.owner.run(job.id); signal?.throwIfAborted(); }
    finally { signal?.removeEventListener('abort', cancel); this.kick(); }
    if (completed.status !== 'committed') fail('COMPACTION_UNAVAILABLE', `Owned summary ${completed.status}; original history retained`);
    const content = [{ type: 'text', text: canonicalJson(completed.resultRef.summary) }];
    return { summary: content, rawOutput: completed.rawMessage.content, provider: completed.modelConfig.provider, model: completed.modelConfig.model, maxTokens: completed.modelConfig.maxTokens };
  }
  scan() {
    if (this.closed) return Promise.resolve(false);
    if (this.scanPromise) return this.scanPromise;
    this.scanPromise = this.scanAdmitted().finally(() => {
      this.scanPromise = null;
      if (this.scanAgain) { this.scanAgain = false; this.kick(); }
    });
    return this.scanPromise;
  }
  async scanAdmitted() {
    const release = await this.admissions.acquire(this.shutdown.signal);
    const started = performance.now();
    try { return await this.scanOne(); }
    finally {
      release();
      if (!this.closed && !this.scanTimingRecorded) {
        this.scanTimingRecorded = true;
        this.diagnostic('scan_timing', { code: 'SCAN_TIMING', message: 'First admitted background scan completed' }, { durationMs: Math.round(performance.now() - started) });
      }
    }
  }
  withReadScope(read) { return this.readScope ? this.readScope.run(read) : read(); }
  async scanOne() {
    if (this.closed) return false;
    this.withReadScope(() => this.planRechecks());
    // A planning failure must not prevent queued jobs from starting.
    try {
      // Keep the admission across batches, never a read scope or transaction.
      const batch = { offset: 0, size: 4 };
      while (this.withReadScope(() => this.planScan(batch))) {
        await yieldToHost();
        if (this.closed) return false;
      }
    } catch (error) { if (!this.closed) this.diagnostic('scan_planning', error); }
    return !this.closed && this.withReadScope(() => this.startReadyJobs());
  }
  planRechecks() {
    for (const intent of this.repo.list('tree_jobs', j => !j.role && j.kind === 'verification' && j.status === 'queued')) {
      try { this.verification.enqueueCorrection(intent); }
      catch (error) {
        if (busy.has(error.code)) continue;
        this.diagnostic('source_recheck_queue', error, { intentId: intent.id });
        if (['JOB_STALE', 'SOURCE_CHANGED', 'RECHECK_EVIDENCE_MISSING'].includes(error.code)) this.repo.command('retireSourceRecheckIntent',
          { requestId: digest(['retire-source-recheck', intent.id]), expected: { ['tree_jobs:' + intent.id]: intent.revision }, input: { intentId: intent.id, reason: error.code } },
          { kind: 'program', id: 'source-recheck' }, () => { this.repo.save('tree_jobs', { ...intent, status: 'stale', error: { code: error.code, message: error.message } }, intent.revision); return { intentId: intent.id }; });
      }
    }
  }
  startReadyJobs() {
    const ready = [...this.repo.list('tree_jobs', j => j.status === 'prepared' && j.role), ...this.jobs.queued()]
      .filter(job => (job.role !== 'learning' || job.input.outputProtocol === CHECKPOINT_LEARNING) &&
        (job.role !== 'verification' || job.input.outputProtocol === REFLECTION_PROTOCOL || job.input.sourceRecheck) &&
        !job.trigger?.nativeCompaction && !retiredConsolidation(job));
    let started = false;
    for (const job of ready.filter(j => !['main', 'attribution'].includes(j.role))) {
      if (!this.backgroundCanRun(job)) continue;
      if (this.workers.size >= (this.nativeModels ? 1 : 2) || this.workers.has(job.id)) continue;
      if (job.role === 'script_writer' && [...this.workers.keys()].some(id => this.jobs.get(id).role === 'script_writer')) continue;
      try { this.jobs.prepare(job.id); }
      catch (error) {
        if (!busy.has(error.code)) {
          this.jobs.transition(job.id, 'stale', { error: { code: error.code, message: error.message } });
          this.diagnostic('job_preparation', error, { jobId: job.id });
          if (job.input.outputProtocol === REFLECTION_PROTOCOL && !job.submittedAt) {
            try {
              const updated = this.signalReflection.enqueue(job.nodeIds[0]);
              if (updated?.status === 'queued') started = true;
            } catch (problem) { this.diagnostic('signal_reflection', problem, { jobId: job.id, nodeId: job.nodeIds[0] }); }
          }
          if (job.input.outputProtocol === INDUCTION_PROTOCOL && !job.submittedAt) started = true;
        }
        continue;
      }
      const promise = this.runWorker(job.id).catch(error => { if (!this.closed && !busy.has(error.code)) this.diagnostic('job_worker', error, { jobId: job.id }); })
        .finally(() => { this.workers.delete(job.id); if (!this.closed) this.kick(); });
      this.workers.set(job.id, promise);
      started = true;
    }
    return started;
  }
  backgroundCanRun(job) {
    const plan = this.nativeModels && this.host.get('arcfoldChatGPTPlan');
    if (!plan || ['main', 'attribution'].includes(job.role) || job.trigger?.nativeCompaction) return true;
    const origin = job.trigger ?? {};
    let source = origin.mainModel;
    try { source ??= this.backgroundModelConfig.source({ ...origin, nodeIds: job.nodeIds })?.modelConfig; }
    catch { /* Older queued jobs may have lost their originating conversation. */ }
    if (!plan.canRunBackground(job.modelConfig, source, job.role)) return false;
    if (!plan.isProvider(job.modelConfig.provider)) return true;
    const turnIds = new Set((job.input.turns ?? []).map(turn => turn.turnId));
    if (!turnIds.size) return true;
    return !this.repo.list('tree_jobs', row => row.role === 'main' && turnIds.has(row.trigger?.turnId))
      .some(row => plan.isProvider(row.modelConfig.provider) && row.modelConfig.provider !== job.modelConfig.provider);
  }
  // Direct callers plan all goals synchronously. The background worker
  // passes a cursor to bound each turn and preserve the initial order.
  planScan(batch = { offset: 0, size: Infinity }) {
    if (this.episodes) {
      if (!this.episodeWorker) {
        this.episodeWorker = this.episodes.drain()
          .catch(error => { if (!this.closed) this.diagnostic('episode_worker',error); })
          .finally(() => { this.episodeWorker = null; this.scheduleIdle(); });
      }
      return false;
    }
    if (!batch.ids) {
      this.learning.planCorrections((error, detail) => { if (!busy.has(error.code)) this.diagnostic('learning_checkpoint', error, detail); });
      const nodes = this.repo.list('tree_nodes', row => !row.deleted && row.lastOwnTurnAt);
      batch.ids = nodes.map(node => node.id);
      if (batch.size === Infinity) batch.nodes = nodes;
    }
    const version = this.repo.readVersion?.();
    if (!batch.departed || version !== batch.version) {
      batch.departed = new Set(this.consolidation.departedGoals());
      batch.due = new Set(this.consolidation.dueGoals());
      batch.version = version;
    }
    const { departed, due } = batch;
    const end = Math.min(batch.offset + batch.size, batch.ids.length);
    for (; batch.offset < end; batch.offset++) {
      const id = batch.ids[batch.offset];
      const node = batch.nodes ? batch.nodes[batch.offset] : this.repo.get('tree_nodes', id);
      if (!batch.nodes && (!node || node.deleted || !node.lastOwnTurnAt)) continue;
      let reason = node.pendingLearningReason, diagnosticKind = 'learning_checkpoint';
      try {
        const pending = this.learning.pendingTurns(node.id);
        const completed = node.status === 'completed' && node.statusOrigin !== 'cascade';
        const departure = departed.has(node.id) ? 'node_leave' : due.has(node.id) ? 'leave_timeout' : null;
        reason ||= completed ? 'node_complete' : departure ?? (pending.length >= LEARNING_CHECKPOINT_TURNS ? 'turn_count' : null);
        if (pending.length && reason) {
          this.learning.enqueue(node.id, reason, pending);
          continue;
        }
        if (!node.learnedThroughTurnId || this.signalReflection.active(node.id)) continue;
        diagnosticKind = 'induction_plan';
        reason = pending.length ? null : completed ? 'node_complete' : departed.has(node.id) ? 'node_leave' : null;
        const plan = this.induction.plan(node, reason);
        if (plan && !this.signalReflection.active(plan.nodeId)) this.induction.enqueue(plan);
      } catch (error) { if (!busy.has(error.code)) this.diagnostic(diagnosticKind, error, { nodeId: node.id, reason }); }
    }
    return end < batch.ids.length;
  }
  async runWorker(id) {
    const slot = await this.workerSlots.acquire(this.shutdown.signal);
    try {
      const result = await this.owner.run(id), release = await this.admissions.acquire(this.shutdown.signal);
      try {
        if (result?.role === 'learning' && result.error)
          this.diagnostic('learning_checkpoint', result.error, { jobId: result.id, nodeId: result.nodeIds[0] });
        this.afterCommit(result);
        if (result?.input?.outputProtocol === REFLECTION_PROTOCOL && result.status === 'stale' && !result.submittedAt) {
          try { this.signalReflection.enqueue(result.nodeIds[0]); }
          catch (error) { this.diagnostic('signal_reflection', error, { nodeId: result.nodeIds[0], jobId: result.id }); }
        }
      } finally { release(); }
    } finally { slot(); }
  }
  kick() {
    if (this.closed || this.scanPending) return;
    if (this.scanPromise) { this.scanAgain = true; return; }
    this.scanPending = true;
    queueMicrotask(() => { this.scanPending = false; void this.scan().then(progress => { if (progress) this.kick(); }).catch(error => { if (!this.closed) this.diagnostic('worker_scan', error); }); });
  }
  async idle() {
    for (;;) { await Promise.all([...this.settlements.values()]); const progress = await this.scan(); await this.episodeWorker; await Promise.all([...this.workers.values()]); if (!progress && !this.workers.size && !this.scanPending) return; }
  }
  scheduleIdle() {
    clearTimeout(this.idleTimer);
    if (this.closed) return;
    const s = this.episodes?.state;
    if (!s) return;
    const idle = s.idleSince !== null && s.done !== s.epoch && s.scanned !== s.epoch ? s.idleSince + 600000 : Infinity;
    const wake = Math.min(idle, this.episodes.nextWake());
    if (!Number.isFinite(wake)) return;
    this.idleTimer = setTimeout(() => this.kick(),Math.min(2147483647,Math.max(0,wake - this.episodes.now())));
    this.idleTimer.unref();
  }
  start() { this.scheduleIdle(); this.timer = setInterval(() => this.kick(), 60000); this.timer.unref(); }
  async close() { this.closed = true; clearInterval(this.timer); clearTimeout(this.idleTimer); this.shutdown.abort(); for (const id of this.mainAdmissions.keys()) this.releaseMain(id); await this.owner.close(); await Promise.allSettled([...this.settlements.values(), ...this.workers.values(), this.scanPromise, this.episodeWorker]); }
}

/** Explicit separate namespace; the legacy bridge/writers are never provided. */
export async function installTreeRuntime(ctx, config, { legacyFilename, episodePolicy } = {}) {
  // The business plugin starts before filesystem/working-directory providers.
  // Runtime capabilities resolve from the native root at operation time, as in
  // the existing bridge; they are checked before admitting any operation.
  const host = ctx.root;
  const path = (value, field) => { if (!isAbsolute(value ?? '')) fail('TREE_CONFIG', `Explicit absolute ${field} required`); return canonicalPath(value); };
  const privateRoot = path(config.privateRoot, 'privateRoot'), runtimeRoot = path(config.runtimeRoot, 'runtimeRoot');
  const treeFilename = path(config.treeFilename, 'treeFilename'), workspace = path(config.workspace, 'workspace');
  if (!beneath(treeFilename, privateRoot) || treeFilename === privateRoot || beneath(runtimeRoot, privateRoot) || beneath(privateRoot, runtimeRoot)) fail('TREE_CONFIG', 'Tree database is private; execution files require a separate root');
  for (const directory of [privateRoot, runtimeRoot]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const timing = new StartupTiming({ directory: privateRoot, logger: ctx.logger });
  const learningExamplesAndAnswerReview = config.learningExamplesAndAnswerReview ?? false;
  if (config.learningExamplesAndAnswerReview !== undefined && typeof config.learningExamplesAndAnswerReview !== 'boolean')
    fail('TREE_CONFIG', 'learningExamplesAndAnswerReview must be a boolean');
  const answerReviewModel = learningExamplesAndAnswerReview ? reviewModel(config.answerReviewModel ?? null) : null;
  const nativeModels = config.adapter === 'dsh-native-v1';
  const budget = config.budget ?? {}, ledgerPath = nativeModels ? null : path(budget.ledgerPath, 'budget.ledgerPath');
  const evidence = path(nativeModels ? config.accounting?.artifactDirectory : budget.artifactDirectory, 'request evidence');
  const webOnly = budget.mode === 'web-only';
  if (nativeModels) {
    if (config.budget || config.models || config.tokenCounter || config.followConversationModel !== true || !config.accounting?.authorization?.authorizationRef)
      fail('TREE_CONFIG', 'Native model routing requires its own explicit consent and the originating conversation choice');
  } else {
    if (budget.mode !== undefined && !webOnly || webOnly && (budget.manifest || budget.scope !== 'web-unlimited' || Object.hasOwn(budget, 'authorizationRef') || Object.hasOwn(budget, 'ceilingCny'))) fail('TREE_CONFIG', 'Web-only accounting must retain its explicit website authority without a test allowance');
    if (!beneath(ledgerPath, privateRoot) || ledgerPath === treeFilename || (webOnly ? !budget.webAuthorization : !budget.authorizationRef)) fail('TREE_CONFIG', 'Explicit private ledger paths and authorization required');
  }
  if (!beneath(evidence, privateRoot) || evidence === privateRoot) fail('TREE_CONFIG', 'Private request evidence path required');
  let lease;
  try { lease = await timing.step('evidence-lease', () => ownEvidenceDirectory(evidence)); }
  catch (error) { timing.finish(error); throw error; }
  let repo, ledger, transport, nativeRecords, runtime, unregister, closing;
  const close = () => closing ??= (async () => {
    try { await runtime?.close(); await transport?.close(); }
    finally { try { unregister?.(); ledger?.close(); repo?.close(); } finally { await lease.close(); } }
  })();
  ctx.effect(() => close, 'close tree workers, metering, storage and evidence ownership');
  try {
    repo = timing.step('open-tree', () => new TreeRepository({ treeFilename, userId: config.userId, legacyFilename }));
    const experiment = budget.manifest?.budgetScope === TREE_TEST_SCOPE;
    ledger = nativeModels ? null : experiment ? new TreeTestLedger({ filename: ledgerPath, manifest: budget.manifest, authorizationRef: budget.authorizationRef, create: budget.create === true })
      : webOnly ? openOwnedWebBudget({ artifactDirectory: evidence, ledgerPath, webAuthorization: budget.webAuthorization, owner: lease }).ledger
      : new BudgetLedger(ledgerPath, { ceilingCny: budget.ceilingCny, authorizationRef: budget.authorizationRef, scope: budget.scope, webAuthorization: budget.webAuthorization, create: false });
    const modelPolicies = experiment ? { [ledger.manifest.model]: ledger.modelPolicy() } : budget.modelPolicies;
    if (!nativeModels && (!modelPolicies || !Object.keys(modelPolicies).length)) fail('TREE_CONFIG', 'Frozen model policies are required');
    const protectedRoots = [privateRoot, ...(config.protectedRoots ?? []).map(p => path(p, 'protectedRoots'))];
    if (legacyFilename) protectedRoots.push(canonicalPath(legacyFilename));
    const resources = new Map(), brokers = new Set();
    const artifacts = new ScriptArtifacts({ repository: repo, directory: join(privateRoot, 'artifacts'), resolveSource: ref => runtime.resolveSource(ref) });
    const sessionPolicy = session => {
      if (!ctx.get('sandboxPolicy')) fail('POLICY_UNAVAILABLE', 'Current native file permissions are required');
      return host.sandboxPolicy.resolve({ session });
    };
    const resourceFor = (directory, uiContext) => {
      directory = realpathSync(directory);
      let resource = resources.get(directory);
      const snapshotOptions = { repository: repo, workspace: directory, storageRoot: join(privateRoot, 'snapshots'), runtimeRoot, protectedRoots };
      if (!resource) {
        const snapshots = new SnapshotService(snapshotOptions), io = new ConfinedWorkspaceIO({ workspace: directory, runtimeRoot, protectedRoots });
        resource = { snapshots, io, cancelSession: id => { for (const broker of brokers) broker.cancelSession(id); },
          brokerFor: ({ agent, actor, exec }) => {
            const context = () => {
              exec.signal.throwIfAborted();
              if (runtime.mainAgents.get(agent.session.id) !== agent || host.agents.currentInitiator() !== agent || agent.status !== 'running') fail('MAIN_REQUIRED', 'Native main tool authority ended');
              return { actor, sessionId: agent.session.id, nativeToolCallId: exec.callId, sessionPolicy: sessionPolicy(agent.session) };
            };
            const broker = new MethodScriptBroker({ repository: repo, artifacts, snapshots, runtimeRoot, protectedRoots, context,
              resolveSource: runtime.resolveSource, readScope: id => runtime.builder.scope(id),
              // Authored files narrow the live native tool's permission; they
              // cannot grant it. Snapshot coverage checks every declared file.
              authorizeWrites: ({ context: current, artifact }) => ({ paths: artifact.writePaths ?? [], authorizationRef: digest({ nativeToolCallId: current.nativeToolCallId, sessionId: current.sessionId, sessionPolicy: current.sessionPolicy, artifactId: artifact.id, artifactRevision: artifact.revision }) }) });
            brokers.add(broker); return broker;
          } };
        resources.set(directory, resource);
      }
      if (!uiContext) return resource;
      const session = ctx.sessions.get(uiContext.sessionId);
      if (!session || host.workingDirectory.get(session) !== directory) fail('SNAPSHOT_UNAVAILABLE', 'Restore session workspace changed');
      return { ...resource, snapshots: new SnapshotService({ ...snapshotOptions, context: () => {
        uiContext.signal.throwIfAborted(); runtime.ui.authorize(uiContext);
        if (ctx.sessions.get(uiContext.sessionId) !== session || host.workingDirectory.get(session) !== directory) fail('WORKSPACE_CHANGED', 'Restore session changed');
        return { ...uiContext, sessionPolicy: sessionPolicy(session) };
      } }) };
    };
    const modelConfig = (role, agent, selection) => {
      if (nativeModels) return nativeModelConfig(role, selection, agent ? host.workingDirectory.get(agent.session) : workspace, config.stage ?? 'desktop');
      const selected = config.models?.[role === 'answer_review' ? 'main' : role]; if (!selected) fail('TREE_CONFIG', `Explicit ${role} model configuration required`);
      const route = role === 'main' ? { ...selected, ...(selection ?? agent?.model?.current?.() ?? agent?.model), maxTokens: agent?.options.maxTokens ?? selected.maxTokens }
        : role === 'answer_review' ? { ...selected, provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort,
          maxTokens: Math.min(selection.maxTokens ?? 8192, 8192) }
        : config.followConversationModel === true ? { ...selected, provider: selection?.provider ?? config.models.main.provider, model: selection?.model ?? config.models.main.model } : selected;
      const policy = modelPolicies[route.model];
      if (route.provider !== 'deepseek-official' || !policy) fail('TREE_CONFIG', 'Role model has no authorized metered route');
      // A resumed/forked native conversation can retain a model other than the
      // current main default. Record the version belonging to the actual route.
      const versions = experiment ? [ledger.manifest.modelVersion] : [...new Set(Object.values(config.models)
        .filter(value => value.provider === route.provider && value.model === route.model).map(value => value.modelVersion))];
      if (versions.length !== 1 || typeof versions[0] !== 'string' || !versions[0]) fail('TREE_CONFIG', 'Selected model requires one explicit matching version');
      return { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort, maxTokens: route.maxTokens,
        preset: role === 'script_writer' ? 'arcfold-tree-writer' : 'arcfold-tree-reader', cwd: agent ? host.workingDirectory.get(agent.session) : workspace,
        modelVersion: versions[0], priceVersion: experiment ? ledger.manifestHash : policy.priceVersion,
        budgetScope: experiment ? TREE_TEST_SCOPE : budget.scope, stage: selected.stage ?? config.stage ?? 'runtime' };
    };
    if (!nativeModels) for (const role of ['attribution', 'learning', 'consolidation', 'verification', 'script_writer']) modelConfig(role);
    if (!nativeModels && !config.tokenCounter) fail('TREE_CONFIG', 'The new tree requires an explicit verified offline token counter');
    if (config.adapter !== undefined && !['desktop-private-v1', 'dsh-native-v1'].includes(config.adapter)) fail('TREE_CONFIG', 'Unknown provider adapter');
    const adapter = await timing.step('model-adapter', async () => config.adapter === 'desktop-private-v1'
      ? await (await import('../desktop/adapter.mjs')).loadDesktopDeepSeekAdapter() : undefined);
    const tokenCounter = nativeModels ? new NativeInputEstimate(host) : new TreeTokenCounter({ python: config.tokenCounter.python, moduleDirectory: join(privateRoot, 'tokenizer-dependency'), adapter });
    const answerReviewCatalog = async () => {
      const catalog = await host.sessionController.modelCatalog();
      return catalog.groups.flatMap(group => group.models.flatMap(model => {
        if (!nativeModels && (group.id !== 'deepseek-official' || !modelPolicies[model.id])) return [];
        const efforts = model.reasoning ? model.reasoning.efforts.map(row => row.id) : [null];
        return [{ provider: group.id, model: model.id, label: model.name, efforts }];
      }));
    };
    const readReviewDocument = async (agent, file, signal, maxBytes) => {
      const fs = host.get('fs');
      if (!fs || fs.sandboxMode !== 'workspace-write' || maxBytes <= 0) return null;
      const cwd = host.workingDirectory.get(agent.session);
      const target = await fs.resolve(file, { cwd, signal });
      if (!beneath(target.targetKey, cwd) || !beneath(target.displayPath, cwd)) return null;
      const bytes = await fs.readBytes(target, signal, maxBytes);
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    };
    runtime = timing.step('create-runtime', () => new TreeRuntime({ repository: repo, episodePolicy, host, createUserMessage, defineTool, modelConfig, nativeModels, learningExamplesAndAnswerReview, answerReviewModel, answerReviewCatalog, readReviewDocument,
      followConversationModel: config.followConversationModel === true, ledgerLookup: id => nativeModels ? nativeRecords?.get(id) : ledger.get(id), artifacts, resourcesFor: resourceFor, tokenCounter,
      createWriterOptions: job => ({ workspaceIO: resourceFor(job.modelConfig.cwd).io, runtimeRoot, protectedRoots }),
      browserScope: context => ctx.sessions.get(context.sessionId) ? { nodeIds: repo.list('tree_nodes', n => !n.deleted).map(n => n.id) } : null }));
    runtime.hostPolicy = supplied => {
      const agent = ctx.get('agents')?.currentInitiator(), policy = supplied ?? sessionPolicy(agent?.session);
      const directory = agent ? host.workingDirectory.get(agent.session) : policy.workspaceRoot;
      return processPolicy({ workspace: directory, runtimeRoot, protectedRoots,
        immutableRoots: [dirname(fileURLToPath(import.meta.url))], sessionPolicy: policy, authorizedWriteRoots: [directory] });
    };
    // This empty legacy facade exists solely for the already-audited authority
    // resolver. It grants no old work/learning ownership and starts no writers.
    const business = Object.freeze({ get: () => null, listAll: () => [] });
    unregister = registerTreeRequestAuthority(business, runtime.owner);
    if (nativeModels) {
      timing.step('model-records', () => {
        nativeRecords = new NativeModelRecords(repo, runtime.owner);
        nativeRecords.recover();
        // An upgrade cannot replay work admitted under a different billing route.
        // Historical data and receipts stay in their original stores.
        for (const job of repo.list('tree_jobs', j => j.role && !nativeModel(j.modelConfig) && ['queued', 'prepared'].includes(j.status)))
          runtime.jobs.transition(job.id, 'cancelled', { error: { code: 'MODEL_ROUTE_UPGRADED', message: '模型通道已更新；保留旧任务原文，不自动重发。' } });
      });
      ctx.on('llm/stream', (options, next) => {
        if (runtime.answerReview.rewriteIdentity(options) || !runtime.owner.owns(options.sessionId)) return next();
        return runtime.answerReview.stream(options, () => runtime.owner.guardStream(options, () => nativeRecords.stream(options, next)));
      }, { prepend: true });
      ctx.provide('arcfoldNativeModelRecords', Object.freeze({ summary: () => nativeRecords.summary() }));
    } else {
      transport = new DeepSeekTransport({ ledger, artifactDirectory: evidence, provider: 'deepseek-official', modelPolicies,
      endpoint: budget.endpoint, allowLocalTestEndpoint: budget.allowLocalTestEndpoint === true, timeoutMs: budget.timeoutMs,
      requestIdentity: options => runtime.answerReview.rewriteIdentity(options) ?? runtime.owner.identity(options),
      beforeDispatch: options => runtime.answerReview.rewriteIdentity(options) ?? runtime.owner.assertRequest(options) });
    await timing.step('transport-recover', () => transport.recover({ exclusive: true }));
    ctx.on('llm/stream', (options, next) => {
      if (!runtime.owner.owns(options.sessionId)) fail('MODEL_OWNER', 'New-tree profile refuses every unowned request');
      transport.validateInput(options);
      if (runtime.answerReview.rewriteIdentity(options)) return next();
      return runtime.answerReview.stream(options, () => runtime.owner.guardStream(options, next));
    }, { prepend: true });
      ctx.provide('arcfoldDeepSeekTransport', Object.freeze({ summary: () => ledger.summary(), createTransport: options => transport.createTransport(options),
        configuration: Object.freeze({ provider: 'deepseek-official', endpoint: transport.endpoint, modelPolicies: transport.modelPolicies }) }));
    }
    ctx.on('session/event', (session, event) => runtime.observe(session, event));
    ctx.provide('arcfoldBusiness', business);
    ctx.provide('arcfoldTreeRuntime', runtime);
    ctx.provide('arcfoldTreeV3', runtime.ui);
    await runtime.recover(timing); timing.step('start-workers', () => runtime.start());
    timing.finish(); return runtime;
  } catch (error) { timing.finish(error); await close(); throw error; }
}
