import { randomUUID } from 'node:crypto';
import { CONTRACT, ROLES, array, canonicalJson, digest, fail, integer, jsonClone, oneOf, shape, text } from './contracts.mjs';
import { compilePrompt, parseFinalOutput, outputBindings } from './prompts.mjs';
import { recordKey } from './repository.mjs';
import { modelView } from './model-view.mjs';
import { MOVE_INVALIDATIONS } from './tree.mjs';
import { CHECKPOINT_LEARNING } from './checkpoint-prompt.mjs';
import { REFLECTION_PROTOCOL } from './reflection-prompt.mjs';
import { INDUCTION_PROTOCOL, INDUCTION_VERSION } from './induction-prompt.mjs';

export const ROLE_LIMITS = Object.freeze({ main: 8192, attribution: 2048, learning: 8192, consolidation: 8192, verification: 8192, script_writer: 8192, answer_review: 8192 });
export const WRITER_TOOLS = Object.freeze(['writer_read', 'writer_list', 'writer_search', 'writer_put', 'writer_probe', 'writer_finish']);
export const TERMINAL_JOBS = Object.freeze(['committed', 'failed', 'unknown', 'invalid_output', 'stale', 'cancelled']);
export function learningCorrectionIntent(job) {
  if (job?.kind !== 'learning' || job.role || job.triggerKind) return false;
  const { turnId, assignmentRevision, sourceRefs } = job.input;
  return Boolean(turnId && Number.isInteger(assignmentRevision) && Array.isArray(sourceRefs) &&
    job.id === digest(['correction_job', 'learning', job.nodeIds[0], { turnId, assignmentRevision, sourceRefs }]));
}
export function retiredJob(job) {
  return !ROLES.includes(job.role) || Boolean(job.input?.sourceRecheck && job.input.knownItems?.some(item => item.kind === 'supplement'));
}
export const CONTEXT_REJECTED = 'CONTEXT_WINDOW_EXCEEDED';
export const LEARNING_PROVIDER_ERROR = 'LEARNING_PROVIDER_ERROR';
export const LEARNING_BACKLOG_SKIPPED = 'LEARNING_BACKLOG_SKIPPED';
export function interruptedInduction(job, code) {
  return job.role === 'consolidation' && job.trigger?.kind === 'induction' &&
    job.input?.outputProtocol === INDUCTION_PROTOCOL && job.modelConfig?.budgetScope === 'dsh-native' &&
    job.modelConfig.provider?.startsWith('chatgpt-plan-') &&
    (code === 'CHATGPT_STREAM_INTERRUPTED' || code === 'CHATGPT_RESPONSE_TIMEOUT');
}
export function providerErrorLearning(job) {
  return job?.role === 'learning' && job.status === 'failed' && job.error?.code === LEARNING_PROVIDER_ERROR && !job.trigger?.retriesProviderError;
}
// A failed learning job whose turn may be frozen again in a later native
// session: either stopped locally before submission, or refused by the
// provider for context size with no output. Paid, unknown and ordinary
// failures never qualify.
export function deferredLearning(job) {
  if (job?.role !== 'learning' || job.status !== 'failed') return false;
  if (job.error?.code === 'LEARNING_PRESSURE') return !job.submittedAt && !job.invocationIds.length;
  return job.error?.code === CONTEXT_REJECTED && job.providerRejected === true && !job.trigger?.retriesProviderError;
}
// Recovery after the host stopped mid-learning. With no request identity the
// guard never released a provider request, so the turn may be learned again in
// the same native session. A job that owns a request identity but left no
// durable result is lost and never retried, so one turn is never paid twice.
export const LEARNING_INTERRUPTED = 'LEARNING_INTERRUPTED';
export const RESULT_LOST = 'RESULT_LOST';
export function interruptedLearning(job) {
  return job?.role === 'learning' && job.status === 'failed' && job.error?.code === LEARNING_INTERRUPTED && job.notSent === true && !job.invocationIds.length;
}
// The native guard refused a learning before any request was released, most
// often because the position it was given already belongs to another request
// (the node's native log no longer matches the tree). Nothing was sent, so the
// turn may be learned once more in a new native session; a retry that is
// refused again stays failed.
export const NATIVE_PRE_DISPATCH = 'NATIVE_PRE_DISPATCH';
export function preDispatchLearning(job) {
  return job?.role === 'learning' && job.status === 'failed' && job.error?.code === NATIVE_PRE_DISPATCH && job.notSent === true && !job.invocationIds.length && !job.trigger?.retriesPreDispatch;
}
// A frozen learning that went stale because its goal moved before it was sent.
// Its experience is unchanged; it may be frozen again once over the new ancestors.
export function movedLearning(job) {
  return job?.role === 'learning' && job.status === 'stale' && job.invalidated === true && MOVE_INVALIDATIONS.includes(job.error) && !job.submittedAt && !job.invocationIds.length && !job.trigger?.refreezesMove;
}
const priority = { attribution: 0, script_writer: 1, learning: 2, consolidation: 3, verification: 4, main: 0 };
const triggers = {
  main: ['user_turn'], attribution: ['human_input'], learning: ['learning_checkpoint', 'episode'],
  consolidation: ['threshold', 'induction', 'leave_timeout', 'node_complete'], verification: ['signal_reflection', 'assignment_correction', 'window'],
  script_writer: ['explicit_script_request', 'learned_script_request'], answer_review: ['final_answer'],
};
export function freezeModelConfig(role, value) {
  shape(value, ['provider', 'model', 'reasoningEffort', 'maxTokens', 'preset', 'cwd', 'modelVersion', 'priceVersion', 'budgetScope', 'stage'], ['contextWindow']);
  for (const key of ['provider', 'model', 'preset', 'cwd', 'modelVersion', 'priceVersion', 'budgetScope', 'stage']) text(value[key], key, 4096);
  if (!value.cwd.startsWith('/')) fail('CONFIG_PATH', 'Explicit absolute working directory required');
  if (value.budgetScope === 'dsh-native') {
    if (value.reasoningEffort !== null) text(value.reasoningEffort, 'reasoning effort', 256);
    if (value.maxTokens !== null) integer(value.maxTokens, 'maxTokens', 1, role === 'main' ? Number.MAX_SAFE_INTEGER : ROLE_LIMITS[role]);
    if (value.contextWindow != null) integer(value.contextWindow, 'context window');
  } else {
    oneOf(value.reasoningEffort, ['off', 'low', 'high', 'max'], 'reasoning effort');
    integer(value.maxTokens, 'maxTokens', 1, role === 'main' && value.budgetScope !== 'arcfold-tree-v3-150cny' ? Number.MAX_SAFE_INTEGER : ROLE_LIMITS[role]);
  }
  return jsonClone(value);
}

// Episode responses are proposals. A disjoint authorized write/read set
// can proceed while an unrelated request is being reconciled. Old jobs with
// no frozen scope retain the conservative node lock.
export function episodeConflict(a,b) {
  const left=a.input?.episodeScope, right=b.input?.episodeScope;
  const overlap=(x,y)=>x.some(k=>y.includes(k));
  const nodeOverlap=overlap(a.nodeIds,b.nodeIds);
  if (!left || !right || a.trigger?.kind!=='episode' || b.trigger?.kind!=='episode') return nodeOverlap;
  if (!a.trigger.taskId || !b.trigger.taskId || a.trigger.taskId===b.trigger.taskId) return true;
  if (![left,right].every(s=>Array.isArray(s.writableNodeIds) && Array.isArray(s.candidates) &&
      Array.isArray(s.sources) && Array.isArray(s.nodeIds) && s.nodeIds.length)) return true;
  if (left.rootId===right.rootId && [left,right].some(s=>s.purpose==='space')) return true;
  return overlap(left.writableNodeIds,right.nodeIds) || overlap(right.writableNodeIds,left.nodeIds) ||
    overlap(left.candidates.map(c=>c.id),right.candidates.map(c=>c.id)) ||
    overlap(left.sources.map(c=>c.id),right.sources.map(c=>c.id));
}

export class TreeJobs {
  constructor({ repository, assertSources, now = () => Date.now() }) {
    if (typeof assertSources !== 'function') fail('SOURCE_RESOLVER_REQUIRED', 'Jobs require a trusted source recheck');
    this.repo = repository; this.assertSources = assertSources; this.now = now;
  }
  get(id) { const job = this.repo.get('tree_jobs', id); if (!job) fail('JOB_NOT_FOUND', 'Model job not found'); return job; }
  #command(type, requestId, input, expected, mutation) { return this.repo.command(type, { requestId, input, expected }, { kind: 'program', id: 'tree-model-jobs' }, mutation); }
  #replace(job, updates) { return this.repo.save('tree_jobs', { ...job, ...updates }, job.revision); }
  assertCurrent(job) {
    if (retiredJob(job)) fail('JOB_STALE', 'This background job is no longer supported');
    if (job.input?.outputProtocol === 'episode-v1') {
      if (job.role !== 'learning' || job.trigger.kind !== 'episode' || this.assertEpisode?.(job) !== true)
        fail('JOB_STALE', 'Episode permission or version changed');
    } else if (job.role === 'learning' && job.input?.outputProtocol !== CHECKPOINT_LEARNING)
      fail('JOB_STALE', 'Legacy learning output is retained for review after upgrading');
    if (job.role === 'answer_review' && job.input.scope.treeRevision !== this.repo.meta().treeRevision)
      fail('JOB_STALE', 'Answer review scope changed');
    if (job.invalidated || ['stale', 'cancelled'].includes(job.status)) fail('JOB_STALE', 'Job scope was invalidated');
    for (const [key, revision] of Object.entries(job.inputRevisionSet)) { const index = key.indexOf(':'); if (index < 1 || this.repo.get(key.slice(0, index), key.slice(index + 1))?.revision !== revision) fail('JOB_STALE', 'A frozen input revision changed'); }
    if (job.role === 'learning' && job.trigger.kind !== 'episode') {
      const [nodeId] = job.nodeIds, node = this.repo.get('tree_nodes', nodeId), checkpoint = job.input.checkpoint;
      if (!node || node.deleted || (node.learnedThroughTurnId ?? null) !== checkpoint.base ||
          (node.currentSummaryId ?? null) !== checkpoint.summaryId ||
          canonicalJson(this.repo.ancestors(nodeId).map(row => row.id)) !== canonicalJson(job.input.scope.ancestorPaths[0]))
        fail('JOB_STALE', 'Checkpoint order, summary or path changed');
    }
    if (job.role === 'verification' && job.input.outputProtocol === REFLECTION_PROTOCOL) {
      const node = this.repo.get('tree_nodes', job.nodeIds[0]);
      if (!node || node.deleted || canonicalJson(node.reflectedThroughSignal ?? null) !== canonicalJson(job.input.reflection.base) ||
          this.repo.meta().treeRevision !== job.input.scope.treeRevision) fail('JOB_STALE', 'Reflection order or scope changed');
    }
    if (job.role === 'consolidation' && job.input.outputProtocol === INDUCTION_PROTOCOL) {
      if (job.prompt.version !== INDUCTION_VERSION)
        fail('JOB_STALE', 'Legacy induction output is retained as history');
      const { pathNodeId, turnId, pathKey } = job.input.induction, node = this.repo.get('tree_nodes', pathNodeId);
      if (!node || node.deleted || node.learnedThroughTurnId !== turnId ||
          job.input.scope.treeRevision !== this.repo.meta().treeRevision ||
          digest(this.repo.ancestors(pathNodeId).map(row => row.id)) !== pathKey)
        fail('JOB_STALE', 'Induction scope or learned turn changed');
    }
    const checked = this.assertSources(job.input.sources);
    if (checked?.then) fail('ASYNC_GUARD', 'Source recheck must be synchronous'); if (checked === false) fail('JOB_STALE', 'A frozen source changed or was withdrawn');
    if (digest(job.input) !== job.inputHash || digest(job.modelConfig) !== job.modelConfigHash || digest(job.prompt.text) !== job.promptHash) fail('JOB_CORRUPT', 'Frozen model input was altered');
    return true;
  }
  enqueue({ role, key, nodeIds, input, revisionSet, config, trigger }) {
    oneOf(role, ROLES, 'role'); text(key, 'stable job key', 512); array(nodeIds, 'nodeIds', 8); if (!nodeIds.length) fail('JOB_SCOPE', 'At least one node is required');
    if (!trigger || !triggers[role].includes(trigger.kind)) fail('JOB_TRIGGER', 'Role requires an explicit host trigger');
    if (['main', 'attribution', 'learning'].includes(role) && !['main', 'user', 'program'].includes(trigger.producerRole)) fail('RECURSIVE_JOB', 'Auxiliary events cannot recursively schedule user learning');
    if (['main', 'attribution'].includes(role) && trigger.origin !== 'user') fail('PROGRAM_NOT_USER', 'Only real human input starts a logical user turn');
    const episode = role === 'learning' && trigger.kind === 'episode';
    if (episode) {
      if (trigger.producerRole !== 'program' || input.outputProtocol !== 'episode-v1' ||
          !input.payload || !input.instructions?.trim() || !trigger.taskId)
        fail('JOB_TRIGGER', 'Only a frozen program batch may request episode processing');
    } else if (role === 'learning') {
      if (trigger.producerRole !== 'program' || input.outputProtocol !== CHECKPOINT_LEARNING || !input.turns?.length)
        fail('JOB_TRIGGER', 'A learning checkpoint needs its frozen host batch');
      oneOf(trigger.reason, ['node_leave', 'leave_timeout', 'node_complete', 'compaction', 'turn_count', 'assignment_correction'], 'checkpoint reason');
      if (trigger.reason === 'assignment_correction') {
        const correction = this.repo.get('tree_jobs', input.checkpoint?.correction), [turn] = input.turns;
        if (!learningCorrectionIntent(correction) || correction.status !== 'queued' ||
            correction.nodeIds[0] !== nodeIds[0] || input.turns.length !== 1 ||
            correction.input.turnId !== turn.turnId || correction.input.assignmentRevision !== turn.assignmentRevision)
          fail('JOB_TRIGGER', 'A correction checkpoint requires the original user correction intent');
      }
    }
    if (role === 'verification' && trigger.kind === 'signal_reflection' &&
        (trigger.producerRole !== 'program' || input.outputProtocol !== REFLECTION_PROTOCOL || nodeIds.length !== 1 || !input.signals?.length))
      fail('JOB_TRIGGER', 'Signal reflection requires one host-owned goal and its frozen signals');
    if (role === 'consolidation' && trigger.kind === 'induction') {
      if (trigger.producerRole !== 'program' || input.outputProtocol !== INDUCTION_PROTOCOL || nodeIds.length !== 1 ||
          trigger.pathNodeId !== input.induction?.pathNodeId || trigger.reason !== input.induction?.reason) fail('JOB_TRIGGER', 'Induction requires one host-owned goal and a learned path');
      oneOf(trigger.reason, ['node_leave', 'node_complete', 'budget', 'review'], 'induction reason');
    }
    if (role === 'answer_review') {
      const main = this.repo.get('tree_jobs', trigger.parentJobId);
      if (trigger.producerRole !== 'program' || main?.role !== 'main' || main.status !== 'submitted' ||
          main.trigger.turnId !== trigger.turnId || canonicalJson(main.nodeIds) !== canonicalJson(nodeIds))
        fail('JOB_TRIGGER', 'Answer review requires its live main turn');
    }
    if (role === 'learning' && nodeIds.length !== 1) fail('JOB_SCOPE', 'Each learning job belongs to one node');
    const id = digest(['model_job', role, key]), prompt = episode
      ? { version: 'episode-v1', text: input.instructions, hash: digest(input.instructions) }
      : compilePrompt(role, input.outputProtocol, { learningExamples: Boolean(input.learningExamples) }), modelConfig = freezeModelConfig(role, config);
    const envelope = { ...jsonClone(input), inputVersion: CONTRACT, role, jobId: id, trigger: jsonClone(trigger) };
    if (canonicalJson(envelope.scope?.nodeIds) !== canonicalJson(nodeIds) || !Array.isArray(envelope.sources) || !Array.isArray(envelope.knownItems) || !envelope.allowedIds) fail('INPUT_CONTRACT', 'A complete frozen scope and reference envelope is required');
    if (!episode && ['learning', 'consolidation', 'verification'].includes(role)) envelope.outputBindings = outputBindings(envelope);
    for (const nodeId of nodeIds) { const node = this.repo.get('tree_nodes', nodeId); if (!node || node.deleted) fail('JOB_SCOPE', 'Unknown scope node'); }
    const inputHash = digest(envelope), inputRevisionSet = jsonClone(revisionSet), specification = { role, key, nodeIds, inputHash, inputRevisionSet, modelConfig, promptHash: prompt.hash };
    const specificationHash = digest(specification), existing = this.repo.get('tree_jobs', id);
    let priorCheckpoints = [], refreeze = false;
    if (existing) {
      if (existing.specificationHash === specificationHash) return existing;
      if (![CHECKPOINT_LEARNING, REFLECTION_PROTOCOL, INDUCTION_PROTOCOL].includes(input.outputProtocol)) fail('JOB_IDENTITY_CONFLICT', 'A job key cannot be reused with different frozen input or configuration');
      if (existing.status !== 'stale' || existing.submittedAt || existing.invocationIds.length ||
          this.repo.list('tree_invocations', call => call.jobId === id).length) return existing;
      refreeze = true;
      priorCheckpoints = [...(existing.priorCheckpoints ?? []), {
        inputHash: existing.inputHash, specificationHash: existing.specificationHash, nativeSessionId: existing.nativeSessionId, error: existing.error,
      }];
    }
    const expected = refreeze ? { ...inputRevisionSet, [recordKey('tree_jobs', id)]: existing.revision } : inputRevisionSet;
    const requestId = refreeze ? digest(['refreeze', id, existing.revision]) : digest(['enqueue', id]);
    this.#command('enqueueModelJob', requestId, specification, expected, () => {
      const job = { id, kind: role, role, scopeKey: nodeIds.join(','), nodeIds, input: envelope, inputHash, inputRevisionSet, modelConfig, modelConfigHash: digest(modelConfig), prompt, promptHash: prompt.hash, specificationHash, status: 'queued', trigger, nativeSessionId: null, invocationIds: [], enqueuedOrder: trigger.ordinal ?? this.repo.meta().lastEventOrdinal,
        ...(refreeze ? { priorCheckpoints } : {}) };
      this.assertCurrent(job); this.repo.save('tree_jobs', job, existing?.revision); return { jobId: id };
    }); return this.get(id);
  }
  prepare(id, workerId = 'local-worker') {
    const current = this.get(id); if (current.status !== 'queued') return current;
    this.#command('prepareModelJob', digest(['prepare', id, current.specificationHash]), { jobId: id, workerId }, { [recordKey('tree_jobs', id)]: current.revision }, () => {
      const job = this.get(id); this.assertCurrent(job);
      const checkpointCompaction = job.trigger.nativeCompaction === true;
      const active = this.repo.list('tree_jobs', j => !j.trigger?.nativeCompaction && ['prepared', 'submitted', 'result_received', 'validated'].includes(j.status));
      if (!checkpointCompaction && !['main', 'attribution'].includes(job.role) && active.filter(j => !['main', 'attribution'].includes(j.role)).length >= 2) fail('WORKER_BUSY', 'Two background model jobs are already active');
      if (job.role === 'script_writer' && active.some(j => j.role === 'script_writer')) fail('WRITER_BUSY', 'Only one writer may run');
      if (!checkpointCompaction && ['learning', 'consolidation'].includes(job.role)) {
        if (this.repo.list('tree_jobs', j => j.role === 'learning' && (j.status === 'unknown' || j.resultLost && j.trigger?.kind==='episode') && episodeConflict(j,job)).length) fail('LEARNING_UNKNOWN', 'Resolve the uncertain prior learning request before starting another checkpoint');
        if (active.some(j => ['learning', 'consolidation'].includes(j.role) && j.nodeIds.some(n => job.nodeIds.includes(n)))) fail('NODE_BUSY', 'This node already has an active learning/consolidation writer');
        if (this.repo.list('tree_jobs', j => j.id !== id && !j.trigger?.nativeCompaction && j.status === 'queued' && ['learning', 'consolidation'].includes(j.role) && episodeConflict(j,job) && j.enqueuedOrder < job.enqueuedOrder).length) fail('NODE_ORDER', 'Earlier node experience must be processed first');
      }
      let nativeSessionId = `session-${randomUUID()}`;
      const contextEpoch = 1;
      if (job.role === 'main') { text(job.trigger.nativeSessionId, 'main native session', 512); integer(job.trigger.nativeTurn, 'main native turn', 1); nativeSessionId = job.trigger.nativeSessionId; }
      this.#replace(job, { status: 'prepared', nativeSessionId, contextEpoch, leaseOwner: workerId, preparedAt: this.repo.now() }); return { jobId: id, nativeSessionId, contextEpoch };
    }); return this.get(id);
  }
  queued() { return this.repo.list('tree_jobs', j => j.status === 'queued' && j.role !== 'answer_review' && ROLES.includes(j.role)).sort((a, b) => priority[a.role] - priority[b.role] || a.enqueuedOrder - b.enqueuedOrder || a.id.localeCompare(b.id)); }
  transition(id, next, details = {}) {
    const current = this.get(id); if (current.status === next) return current;
    const allowed = { prepared: ['submitted', 'failed', 'stale', 'cancelled', 'unknown'], submitted: ['result_received', 'unknown', 'cancelled', 'stale'], unknown: ['result_received'], result_received: ['validated', 'invalid_output', 'stale', 'unknown'], validated: ['committed', 'stale', 'cancelled'], queued: ['failed', 'stale', 'cancelled'] };
    if (!allowed[current.status]?.includes(next)) fail('JOB_TRANSITION', `Cannot change ${current.status} to ${next}`);
    this.#command('transitionModelJob', digest(['transition', id, current.status, next, current.revision]), { jobId: id, next, details }, { [recordKey('tree_jobs', id)]: current.revision }, () => {
      this.#replace(current, { ...details, status: next, ...(TERMINAL_JOBS.includes(next) ? { leaseOwner: null } : {}) }); return { jobId: id, status: next };
    }); return this.get(id);
  }
  submit(id) { const job = this.get(id); this.assertCurrent(job); return this.transition(id, 'submitted', { submittedAt: this.repo.now(), startedMs: this.now() }); }
  failBeforeInvocation(id, { nativeLogRef, eventsHash, reason }) {
    const job = this.get(id);
    if (!['submitted', 'unknown'].includes(job.status) || job.invocationIds.length || this.repo.list('tree_invocations', call => call.jobId === id).length) fail('INVOCATION_EXISTS', 'Only a durably ended, never admitted request can be recorded as not sent');
    text(nativeLogRef, 'native failure receipt', 4096); text(eventsHash, 'native failure hash', 128); text(reason, 'native failure reason', 4096);
    this.#command('recordPreDispatchFailure', digest(['not-sent', id, eventsHash]), { jobId: id, nativeLogRef, eventsHash, reason }, { [recordKey('tree_jobs', id)]: job.revision }, () => {
      this.#replace(job, { status: 'failed', leaseOwner: null, nativeLogRef, eventsHash, error: { code: 'NATIVE_PRE_DISPATCH', message: reason }, notSent: true }); return { jobId: id, status: 'failed' };
    }); return this.get(id);
  }
  // Only recovery calls this, after the native session was read without a live
  // owner and held no complete result and no input message for this job.
  failInterrupted(id, { eventsHash, nativeLogRef }) {
    const job = this.get(id);
    if (job.role !== 'learning' || job.status !== 'unknown') fail('INTERRUPTION_STATE', 'Only an uncertain learning request can be resolved as interrupted');
    text(eventsHash, 'native events hash', 128); if (nativeLogRef !== undefined) text(nativeLogRef, 'native failure receipt', 4096);
    const sent = job.invocationIds.length > 0 || this.repo.list('tree_invocations', call => call.jobId === id).length > 0;
    const error = sent ? { code: RESULT_LOST, message: 'Host stopped after the request was released; no durable result, not retried' }
      : { code: LEARNING_INTERRUPTED, message: 'Host stopped before the request was released; not sent' };
    this.#command('recordInterruptedLearning', digest(['interrupted', id, eventsHash]), { jobId: id, eventsHash, code: error.code }, { [recordKey('tree_jobs', id)]: job.revision }, () => {
      this.#replace(job, { status: 'failed', leaseOwner: null, eventsHash, error, ...(nativeLogRef ? { nativeLogRef } : {}), ...(sent ? { resultLost: true } : { notSent: true }) }); return { jobId: id, status: 'failed' };
    }); return this.get(id);
  }
  failRejected(id, { nativeLogRef, eventsHash, code, message }) {
    const job = this.get(id);
    if (!['submitted', 'unknown'].includes(job.status) || !job.invocationIds.length) fail('REJECTION_STATE', 'Only a submitted request with a guarded identity can be recorded as provider-rejected');
    text(nativeLogRef, 'native failure receipt', 4096); text(eventsHash, 'native failure hash', 128); text(code, 'provider error code', 256); text(message, 'provider error message', 4096);
    this.#command('recordProviderRejection', digest(['provider-rejected', id, eventsHash]), { jobId: id, nativeLogRef, eventsHash, code }, { [recordKey('tree_jobs', id)]: job.revision }, () => {
      this.#replace(job, { status: 'failed', leaseOwner: null, nativeLogRef, eventsHash, error: { code, message }, providerRejected: true }); return { jobId: id, status: 'failed' };
    }); return this.get(id);
  }
  failProviderError(id, { nativeLogRef, eventsHash, code, message, delay, requestId, responseId }) {
    const job = this.get(id);
    const interrupted = interruptedInduction(job, code);
    if ((!interrupted && job.role !== 'learning') || !['submitted', 'unknown'].includes(job.status) || !job.invocationIds.length)
      fail('PROVIDER_ERROR_STATE', 'An ended learning request or interrupted induction with guarded identities is required');
    text(nativeLogRef, 'native failure receipt', 4096); text(eventsHash, 'native failure hash', 128); text(code, 'provider error code', 256); text(message, 'provider error message', 4096);
    let recovery;
    if (code === 'CHATGPT_LEARNING_OVERLOADED' && job.input.outputProtocol === 'episode-v1') {
      const attempt = (job.trigger.overloadAttempt ?? 0) + 1;
      const failedAt = this.now();
      integer(delay, 'overload delay', 1, 8640000000000000 - failedAt);
      const wait = Math.max(delay, Math.min(3600000, Math.max(30000,delay) * 2 ** Math.min(8,attempt-1)));
      recovery = { attempt, failedAt, delay, retryAt: failedAt + wait, requestId, responseId, reason:'server_is_overloaded' };
    }
    this.#command(interrupted ? 'recordInductionInterruption' : 'recordLearningProviderError', digest(['provider-error', id, eventsHash]), { jobId: id, nativeLogRef, eventsHash, code }, { [recordKey('tree_jobs', id)]: job.revision }, () => {
      this.#replace(job, { status: 'failed', leaseOwner: null, nativeLogRef, eventsHash, ...(recovery ? { recovery } : {}), error: { code: interrupted ? 'INDUCTION_INTERRUPTED' : LEARNING_PROVIDER_ERROR, message, nativeCode: code } });
      return { jobId: id, status: 'failed' };
    }); return this.get(id);
  }
  recordError(id, error) {
    const job = this.get(id), details = { code: error.code ?? 'HOST_ERROR', message: error.message };
    this.#command('recordModelJobError', digest(['job-error', id, job.revision]), { jobId: id, error: details }, { [recordKey('tree_jobs', id)]: job.revision }, () => {
      this.#replace(job, { error: details }); return { jobId: id };
    }); return this.get(id);
  }
  bindMessage(id, message) {
    const job = this.get(id);
    if (job.nativeMessage) { if (canonicalJson(job.nativeMessage) !== canonicalJson(message)) fail('MESSAGE_CONFLICT', 'The native input identity is immutable'); return job; }
    if (job.status !== 'prepared' || message.role !== 'user' || !message.id || message.source?.kind !== 'arcfold/tree-job' || message.source.jobId !== job.id || message.source.inputHash !== job.inputHash || canonicalJson(message.content) !== canonicalJson([{ type: 'text', text: canonicalJson(modelView(job.input)) }])) fail('MESSAGE_CONFLICT', 'Exact host-created input message required before submission');
    this.#command('bindModelMessage', digest(['native-message', id, job.specificationHash]), { jobId: id, message }, { [recordKey('tree_jobs', id)]: job.revision }, () => { this.#replace(job, { nativeMessage: jsonClone(message) }); return { jobId: id, messageId: message.id }; }); return this.get(id);
  }
  admitInvocation(id, { turn, step, stepStartSeq, requestHash, allowedTools, inputOriginals, episodeMeasurement }) {
    const job = this.get(id); if (job.status !== 'submitted') fail('JOB_NOT_SUBMITTED', 'Request has no submitted job'); this.assertCurrent(job);
    for (const n of [turn, step, stepStartSeq]) integer(n, 'native position', 0);
    const position = { sessionId: job.nativeSessionId, turn, step, stepStartSeq }, requestId = `dsh-messages-${digest(position)}`, invocationId = digest(['tree_invocation', requestId]);
    const existing = this.repo.get('tree_invocations', invocationId);
    if (existing) { if (existing.jobId !== id || existing.requestHash !== requestHash || existing.state !== 'admitted') fail('INVOCATION_REPLAY', `Native position already owns a different or finished request (${existing.jobId})`); return existing; }
    if (job.role !== 'main' && job.role !== 'script_writer' && job.invocationIds.length >= 1) fail('ROLE_CALL_LIMIT', 'Reader roles have one model request per job');
    if (job.role === 'script_writer' && (job.invocationIds.length >= 12 || this.now() - job.startedMs >= 120000)) fail('WRITER_LIMIT', 'Writer step/time limit reached');
    const tools = [...allowedTools].sort();
    if (!['main', 'script_writer'].includes(job.role) && tools.length || job.role === 'script_writer' && tools.some(t => !WRITER_TOOLS.includes(t))) fail('ROLE_TOOLS', 'Role tools exceed the frozen allowlist');
    this.#command('admitModelInvocation', digest(['admit', invocationId]), { jobId: id, position, requestHash, allowedTools: tools }, { [recordKey('tree_jobs', id)]: job.revision }, () => {
      this.repo.save('tree_invocations', { id: invocationId, jobId: id, role: job.role, nativeSessionId: job.nativeSessionId, nativeTurn: turn, nativeStep: step, stepStartSeq, ordinal: job.invocationIds.length + 1, modelConfigHash: job.modelConfigHash, promptHash: job.promptHash, inputHash: job.inputHash, requestHash, allowedTools: tools, ...(episodeMeasurement ? {episodeMeasurement} : {}), ...(inputOriginals ? { inputOriginals } : {}), state: 'admitted', ledgerRequestId: requestId });
      this.#replace(job, { invocationIds: [...job.invocationIds, invocationId] }); return { invocationId, requestId };
    }); return this.repo.get('tree_invocations', invocationId);
  }
  invocationResult(invocationId, details) {
    const invocation = this.repo.get('tree_invocations', invocationId); if (!invocation) fail('INVOCATION_MISSING', 'No request identity');
    shape(details, ['state'], ['usage', 'resultHash', 'nativeLogRef']); oneOf(details.state, ['result_received', 'unknown'], 'invocation result');
    if (invocation.state === 'result_received') { if (details.resultHash !== invocation.resultHash) fail('RESULT_CONFLICT', 'A request has one immutable result'); return invocation; }
    this.#command('recordInvocationResult', digest(['invocation-result', invocationId, details.state]), { invocationId, ...details }, { [recordKey('tree_invocations', invocationId)]: invocation.revision }, () => { this.repo.save('tree_invocations', { ...invocation, ...details }, invocation.revision); return { invocationId }; }); return this.repo.get('tree_invocations', invocationId);
  }
  receive(id, { message, nativeLogRef, eventsHash }) {
    const job = this.get(id); text(nativeLogRef, 'durable native log reference', 4096); text(eventsHash, 'native events hash', 128);
    const resultHash = digest(message);
    if (job.resultHash) {
      if (job.resultHash !== resultHash) fail('RESULT_CONFLICT', 'A job cannot replace its received result');
      return job.status === 'unknown' ? this.transition(id, 'result_received') : job;
    }
    const retry = job.role === 'learning' && job.input.outputProtocol === CHECKPOINT_LEARNING && !job.trigger.retriesCheckpoint;
    return this.transition(id, 'result_received', { rawMessage: jsonClone(message), resultHash, nativeLogRef, eventsHash,
      resultReceivedAt: this.repo.now(), ...(retry ? { checkpointOutputRetry: true } : {}) });
  }
  validate(id) {
    const job = this.get(id);
    if (['validated', 'committed', 'invalid_output', 'stale'].includes(job.status)) return job;
    if (job.status !== 'result_received') fail('RESULT_REQUIRED', 'Durable received output required');
    let status, details;
    try {
      this.assertCurrent(job);
      const parsed = job.role === 'main' ? { result: { message: job.rawMessage }, rawHash: digest(job.rawMessage) } : parseFinalOutput(job.role, job.rawMessage, job.input);
      status = 'validated';
      details = { validatedResult: parsed.result, outputEnvelope: { schemaVersion: CONTRACT, jobId: id, inputHash: job.inputHash, result: parsed.result }, rawHash: parsed.rawHash, rejectedItems: parsed.rejectedItems ?? [] };
    } catch (e) {
      status = e.code === 'JOB_STALE' ? 'stale' : 'invalid_output';
      details = { error: { code: e.code ?? 'OUTPUT_JSON', message: e.message, validationErrors: e.validationErrors ?? e.errors ?? [] }, rawHash: e.rawHash ?? digest(job.rawMessage),
        ...(e.rejectedItems ? { rejectedItems: e.rejectedItems } : {}) };
    }
    return this.transition(id, status, details);
  }
  commit(id, applyResult = () => ({})) {
    const job = this.get(id); if (job.status === 'committed') return job;
    if (job.status !== 'validated') fail('VALIDATED_REQUIRED', 'Only validated output can commit');
    try {
      return this.repo.transaction(() => {
        this.assertCurrent(this.get(id));
        const result = applyResult(jsonClone(job.validatedResult), { job, requestId: digest(['apply-model-result', id]) });
        if (result?.then) fail('ASYNC_COMMIT', 'Domain application must be synchronous');
        return this.transition(id, 'committed', { resultRef: jsonClone(result), committedAt: this.repo.now() });
      });
    } catch (e) { if (e.code === 'JOB_STALE') return this.transition(id, 'stale', { error: { code: e.code, message: e.message } }); throw e; }
  }

}
