import { measureEpisode } from './episode-capacity.mjs';
import { canonicalJson, digest, fail } from './contracts.mjs';
import { WRITER_TOOLS, TERMINAL_JOBS, CONTEXT_REJECTED, interruptedInduction, retiredJob } from './jobs.mjs';
import { directoryContext, contextMatches } from '../learning-runner.mjs';
import { compilePrompt } from './prompts.mjs';
import { modelView, projectJobMessage } from './model-view.mjs';
import { nativeAgentOptions, nativeModel } from './native-models.mjs';
import { nativeResponseComplete } from './native-model-records.mjs';
import { LlmError, lastAssistantStreamChunk } from '@deepseek-ai/dsh-llm';

// The single turn carrying this job's input ended because the host disposed
// the agent, and no assistant answer was recorded inside it.
// Returns that turn's end event, or null.
function disposedWithoutAnswer(events, own) {
  if (own.length !== 1) return null;
  const start = events.findLast(e => e.type === 'turn/start' && e.seq < own[0].seq);
  const end = start && events.find(e => e.type === 'turn/end' && e.data?.turn === start.data?.turn && e.seq > own[0].seq);
  if (!end || end.data?.reason?.kind !== 'aborted' || end.data.reason.reason?.kind !== 'disposed') return null;
  return events.some(e => e.type === 'assistant/message' && e.seq > start.seq && e.seq < end.seq) ? null : end;
}
function matchesJobMessage(message, original) {
  if (!original) return false;
  const actual = canonicalJson(message);
  return actual === canonicalJson(original) || actual === canonicalJson(projectJobMessage(original));
}
// A main job spans many native steps. Keep its admitted config immutable and
// prove a later directory from the host events, never from model text alone.
function confirmedDirectory(session, job, position, messages, cwd) {
  const { turn, step, stepStartSeq } = position;
  if (job.role !== 'main' || turn !== job.trigger.nativeTurn || session.id !== job.trigger.nativeSessionId) return false;
  const events = session.snapshotEvents();
  const start = events.findLast(e => e.type === 'turn/start');
  const change = events.findLast(e => e.type === 'working-directory/change');
  if (!start || start.data.turn !== turn || !change || change.seq <= start.seq ||
      change.seq >= stepStartSeq || change.data.cwd !== cwd) return false;
  const call = events.findLast(e => e.seq < change.seq && e.type === 'tool/call');
  if (!call || call.seq <= start.seq || call.data.name !== 'working_directory' ||
      call.data.turn !== turn || !(call.data.step < step) || !call.data.callId) return false;
  if (events.some(e => e.seq > call.seq && e.seq < change.seq &&
      (e.type === 'working-directory/change' || e.type === 'step/end'))) return false;
  let args;
  try { args = JSON.parse(call.data.arguments); } catch { return false; }
  if (typeof args?.cd !== 'string' || !args.cd.trim()) return false;
  const result = events.find(e => e.seq > call.seq && e.type === 'tool/result' &&
    e.data.message.toolCallId === call.data.callId);
  if (!result || result.seq <= change.seq || result.seq >= stepStartSeq ||
      result.data.turn !== turn || result.data.step !== call.data.step) return false;
  const message = result.data.message;
  if (message.isError !== false || message.content.length !== 1 ||
      message.content[0].type !== 'text' || message.content[0].text !== cwd) return false;
  const context = messages.findLast(m => m.source?.kind === 'runtime-context');
  const sections = context?.source.sections?.filter(s => s.name === 'working-directory:current');
  const expected = directoryContext(cwd).source.sections[0].text;
  return context?.source.form === 'snapshot' && sections?.length === 1 && sections[0].text === expected &&
    context.content.some(b => b.type === 'text' && b.text.split('\n').includes(expected));
}

// Match the native host's forAdapter projection before admission. A foreign
// provider's private replay payload never reaches Claude; retain all visible blocks.
const requestHash = options => {
  const messages = options.provider !== 'arcfold-claude-subscription' ? options.messages : options.messages.map(message => {
    const source = message.source;
    if (message.role !== 'assistant' || source?.replayState === undefined || source.provider === options.provider) return message;
    return { ...message, source: { kind: 'model', provider: source.provider, model: source.model } };
  });
  return digest({ messages, tools: options.tools ?? [], toolHistory: options.toolHistory ?? null });
};
export function nativePosition(session, allowRetry = false) {
  const events = session.snapshotEvents(), start = events.findLast(e => e.type === 'step/start'), turn = events.findLast(e => e.type === 'turn/start');
  if (!start || !turn || !Number.isSafeInteger(start.data.turn) || !Number.isSafeInteger(start.data.step) || turn.data.turn !== start.data.turn || turn.seq >= start.seq) fail('NATIVE_STEP', 'No live unattempted native step');
  const tail = events.filter(e => e.seq > start.seq);
  if (tail.some(e => ['assistant/message', 'step/end', 'turn/end'].includes(e.type))) fail('NATIVE_STEP', 'Native step already answered or ended');
  const attempts = tail.filter(e => e.type === 'assistant/attempt');
  for (const [index, attempt] of attempts.entries()) {
    const until = attempts[index + 1]?.seq ?? Infinity;
    const finish = Array.isArray(attempt.data?.stream) && lastAssistantStreamChunk(attempt.data.stream, 'finish');
    const output = attempt.data?.stream?.some(r => r.type !== 'chunk' || ['text-delta', 'reasoning-delta', 'tool-call-delta'].includes(r.chunk?.type));
    const retry = tail.find(e => e.type === 'llm/retry' && e.seq > attempt.seq && e.seq < until);
    const resumed = retry && tail.find(e => e.type === 'llm/retry-started' && e.seq > retry.seq && e.seq < until && e.data?.retryId === retry.data?.retryId);
    if (!allowRetry || finish?.reason?.kind !== 'error' || typeof finish.reason.failure?.code !== 'string' || !finish.reason.failure.code || output || !retry || !resumed ||
      typeof retry.data?.retryId !== 'string' || !retry.data.retryId ||
      [attempt, retry, resumed].some(e => e.data?.turn !== start.data.turn || e.data?.step !== start.data.step) ||
      retry.data.mode !== 'normal' || retry.data.retry !== index + 1 || resumed.data.retry !== retry.data.retry ||
      !Number.isSafeInteger(retry.data.maxRetries) || retry.data.retry > Math.min(5, retry.data.maxRetries) ||
      retry.data.failure?.code !== finish.reason.failure?.code) fail('NATIVE_STEP', 'No authorized native retry for this step');
  }
  return { turn: start.data.turn, step: start.data.step, stepStartSeq: start.seq, retryCount: attempts.length, events };
}

function originalMessagesInRequest(messages) {
  const fingerprints = [], embeddedSourceIds = [], historyCalls = new Set();
  let incompleteHistory = false;
  for (const message of messages) {
    if (message.source?.kind === 'user' && message.id)
      fingerprints.push(digest([message.id, message.content.filter(block => block.type !== 'reasoning')]));
    for (const block of message.content)
      if (message.role === 'assistant' && block.type === 'tool-call' && block.name === 'arcfold_read_history') historyCalls.add(block.id);
    if (message.source?.kind === 'arcfold/tree-context' && message.source.componentKey?.startsWith('cross-session:')) {
      const original = JSON.parse(message.content[0].text);
      for (const turn of original.recentOtherSessions ?? [])
        for (const source of turn.messages) if (source.role === 'user') embeddedSourceIds.push(source.sourceId);
    }
    if (message.role !== 'tool' || message.isError || !historyCalls.has(message.toolCallId)) continue;
    for (const block of message.content.filter(block => block.type === 'text')) {
      try {
        const result = JSON.parse(block.text);
        for (const item of (result.value ?? result).items ?? []) {
          if (!Object.hasOwn(item, 'complete')) continue; // A summary is not an original.
          if (!item.complete) { incompleteHistory = true; continue; }
          for (const source of JSON.parse(item.text).sources)
            if (source.role === 'user' && source.origin === 'user') embeddedSourceIds.push(source.id);
        }
      } catch { incompleteHistory = true; }
    }
  }
  return { fingerprints: [...new Set(fingerprints)], embeddedSourceIds: [...new Set(embeddedSourceIds)], incompleteHistory };
}

/** Uses DSH create/resume/followup/whenIdle. There is no second agent/tool loop. */
export class TreeModelOwner {
  constructor({ jobs, host, createUserMessage, ledgerLookup = () => null, applyResult = () => ({}), mountWriterTools, verifyMainInput, inputTokenCount, timers = { setTimeout, clearTimeout } }) {
    Object.assign(this, { jobs, host, createUserMessage, ledgerLookup, applyResult, mountWriterTools, verifyMainInput, inputTokenCount, timers });
    this.handles = new Map(); this.running = new Map(); this.closed = false;
  }
  owns(sessionId) { return this.jobs.repo.list('tree_jobs', j => j.nativeSessionId === sessionId && ['prepared', 'submitted', 'result_received', 'validated'].includes(j.status)).length > 0; }
  jobFor(sessionId) {
    const owners = this.jobs.repo.list('tree_jobs', j => j.nativeSessionId === sessionId && ['prepared', 'submitted', 'result_received', 'validated'].includes(j.status));
    if (owners.length !== 1) fail('MODEL_OWNER', 'One active tree job must own this native session'); return owners[0];
  }
  messageFor(job) {
    if (!job.nativeMessage) fail('MESSAGE_MISSING', 'Native input identity must be persisted before sending'); return job.nativeMessage;
  }
  assertProjection(job, options) {
    if (options.purpose !== undefined || options.system !== undefined) fail('PURPOSE_BYPASS', 'Tree roles use owned native messages, never purpose calls');
    const config = job.modelConfig;
    if (['provider', 'model', 'reasoningEffort', 'maxTokens'].some(k => nativeModel(config) ? (options[k] ?? null) !== (config[k] ?? null) : options[k] !== config[k])) fail('MODEL_CONFIG_CHANGED', 'Actual request differs from frozen model configuration');
    const session = this.host.sessions.get(options.sessionId), header = session?.requestHeader()?.config;
    if (!session || !header || ['provider', 'model', 'reasoningEffort', 'maxTokens'].some(k => header[k] !== options[k])) fail('NATIVE_CONFIG_CHANGED', 'Native header and provider configuration disagree');
    const systems = options.messages.filter(m => m.role === 'system').flatMap(m => m.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n');
    if (job.role === 'main') {
      const check = this.verifyMainInput?.(job, options);
      if (check !== true) throw new LlmError(check?.message ?? '主对话发送前核对未通过，请重新发送本轮原话。', 'MAIN_INPUT_GUARD');
    } else {
      if (systems !== job.prompt.text) fail('PROMPT_CHANGED', 'Auxiliary fixed prompt changed');
      let current = 0;
      for (const message of options.messages.filter(m => m.role !== 'system')) {
        if (message.source?.kind === 'arcfold/tree-job') {
          const sourceJob = this.jobs.repo.get('tree_jobs', message.source.jobId);
          if (!sourceJob || sourceJob.nativeSessionId !== job.nativeSessionId || sourceJob.id !== job.id) fail('FOREIGN_JOB_INPUT', 'This session contains input from an unrelated or unresolved job');
          const expected = projectJobMessage(this.messageFor(sourceJob));
          if (canonicalJson(message) !== canonicalJson(expected)) fail('JOB_INPUT_CHANGED', 'Program input differs from the frozen envelope');
          current++;
        } else if (message.source?.kind === 'runtime-context') {
          if (!contextMatches(message, directoryContext(config.cwd))) fail('RUNTIME_CONTEXT_CHANGED', 'Unexpected native context');
        } else if (!['assistant', 'tool', 'developer'].includes(message.role) || message.role === 'developer' && job.role !== 'script_writer' || message.role === 'tool' && job.role !== 'script_writer') fail('FOREIGN_JOB_INPUT', 'Unexpected input in an auxiliary session');
      }
      if (current !== 1) fail('JOB_INPUT_MISSING', 'Exactly one current job envelope is required');
    }
    const tools = (options.tools ?? []).map(t => t.name), history = options.toolHistory;
    if (!['main', 'script_writer'].includes(job.role) && (tools.length || history?.tools?.length || history?.updates?.length)) fail('ROLE_TOOLS', 'Reader roles must have no tools or tool history');
    if (job.role === 'script_writer') {
      const names = [...tools, ...(history?.tools ?? []).map(t => t.name), ...(history?.updates ?? []).flatMap(u => (u.additions ?? []).map(t => t.name))];
      if (names.some(name => !WRITER_TOOLS.includes(name))) fail('ROLE_TOOLS', 'Writer has only the broker tool allowlist');
    }
    // Reservation still uses the declared 1M bound. This byte guard is a separate
    // conservative small-input limit; long-context tests require a trusted full
    // message/system/tools token counter instead of a character-ratio estimate.
    if (job.modelConfig.budgetScope === 'arcfold-tree-v3-150cny') {
      const measured = this.inputTokenCount?.(options);
      if (measured?.then) fail('ASYNC_GUARD', 'Input counting must be synchronous');
      if (measured !== undefined) {
        if (!Number.isSafeInteger(measured) || measured < 0 || measured > (job.trigger.longContextTest === true ? 160000 : 128000)) fail('INPUT_LIMIT', 'Full request token count exceeds the test limit');
      } else if (job.trigger.longContextTest || job.input?.outputProtocol !== 'episode-v1' && Buffer.byteLength(canonicalJson({ messages: options.messages, tools: options.tools ?? [], toolHistory: history ?? null })) > 96000) fail('INPUT_COUNTER_REQUIRED', 'Long input requires a trusted tokenizer; no rough estimate may bypass the limit');
    }
    this.jobs.assertCurrent(job); return tools;
  }
  guardStream(options, next) {
    if (!this.owns(options.sessionId)) return next(); const owner = this;
    return (async function* () {
      if (owner.closed) fail('OWNER_CLOSED', 'Tree model owner is closed'); options.signal?.throwIfAborted();
      await owner.prepareInput?.(options); options.signal?.throwIfAborted();
      const job = owner.jobFor(options.sessionId), tools = owner.assertProjection(job, options), position = nativePosition(owner.host.sessions.get(options.sessionId), job.role !== 'answer_review' && nativeModel(job.modelConfig));
      let episodeMeasurement;
      if (job.input?.outputProtocol==='episode-v1') {
        episodeMeasurement=measureEpisode(job.modelConfig,options,{
          count:owner.inputTokenCount,meter:owner.host.get?.('tokenMeter') ?? owner.host.tokenMeter});
        if (!episodeMeasurement.ok) fail('EPISODE_CAPACITY',JSON.stringify(episodeMeasurement));
      }
      const inputOriginals = job.role === 'main' ? originalMessagesInRequest(options.messages) : undefined;
      owner.jobs.admitInvocation(job.id, { ...position, episodeMeasurement, requestHash: requestHash(options), allowedTools: tools, inputOriginals });
      yield* next();
    })();
  }
  identity(options, session = this.host.sessions.get(options.sessionId)) {
    const job = this.jobFor(options.sessionId); this.assertProjection(job, options); const position = nativePosition(session, job.role !== 'answer_review' && nativeModel(job.modelConfig));
    const invocation = this.jobs.repo.list('tree_invocations', i => i.jobId === job.id && i.nativeSessionId === session.id && i.stepStartSeq === position.stepStartSeq)[0];
    if (!invocation || invocation.state !== 'admitted' || invocation.requestHash !== requestHash(options)) fail('INVOCATION_GUARD', 'Request did not pass the exact tree step guard');
    // Hashing a long session's whole log takes over a second, and this runs twice
    // per request. Native requests never record the value, so compute it only if
    // it is read; the metered transport still stores it with every request.
    let prefixHash;
    const prefix = () => prefixHash ??= digest(position.events);
    const lazy = nativeModel(job.modelConfig);
    const identity = { requestId: invocation.ledgerRequestId, metadata: { ...(job.trigger.repairEvidence ?? {}), owner: 'arcfold-dsh-tree-v3', sessionId: session.id, turn: position.turn, step: position.step, stepStartSeq: position.stepStartSeq, nativeThroughSeq: position.events.at(-1).seq, nativeRetry: position.retryCount, ...(lazy ? {} : { nativePrefixHash: prefix() }), role: job.role, treeJobId: job.id, treeInvocationId: invocation.id, treeInputHash: job.inputHash, promptHash: job.promptHash, modelConfigHash: job.modelConfigHash, modelVersion: job.modelConfig.modelVersion, treePriceVersion: job.modelConfig.priceVersion, budgetScope: job.modelConfig.budgetScope, stage: job.modelConfig.stage } };
    if (lazy) Object.defineProperty(identity.metadata, 'nativePrefixHash', { enumerable: true, get: prefix });
    return identity;
  }
  assertRequest(options) {
    const identity = this.identity(options), job = this.jobFor(options.sessionId);
    if (job.status !== 'submitted') fail('MODEL_OWNER', 'Job is no longer submitted');
    if (this.host.workingDirectory) {
      const session = this.host.sessions.get(options.sessionId), cwd = this.host.workingDirectory.get(session);
      if (cwd !== job.modelConfig.cwd && !confirmedDirectory(session, job, identity.metadata, options.messages, cwd))
        fail('WORKSPACE_CHANGED', 'Native working directory changed');
    }
    return identity;
  }
  async setup(agentCtx, id) {
    const job = this.jobs.get(id);
    if (!this.host.agentPresets) fail('PRESET_REQUIRED', 'Owned roles require the native preset registry');
    await this.host.agentPresets.mount(agentCtx, job.modelConfig.preset);
    if (job.role !== 'main') {
      // Native restrictions mask inherited tools; broker tools register locally.
      // The request guard separately checks all visible scoped tool names.
      agentCtx.tools.restrict({ allow: [] });
      agentCtx.systemPrompt.suppressRuntimeContext();
    }
    agentCtx.systemPrompt.section({ name: 'arcfold:tree-role', order: 50, interpolate: false, complete: job.role !== 'main', text: job.prompt.text });
    if (job.role === 'script_writer') {
      if (!this.mountWriterTools) fail('WRITER_BROKER_REQUIRED', 'Writer requires dedicated broker tools'); await this.mountWriterTools(agentCtx, job);
      agentCtx.on('tools/pre-execute', async (exec, next) => {
        if (!WRITER_TOOLS.includes(exec.name)) fail('ROLE_TOOLS', 'Unapproved writer tool');
        this.jobs.assertCurrent(this.jobs.get(id)); const result = await next(); this.jobs.assertCurrent(this.jobs.get(id)); return result;
      });
    }
    agentCtx.on('agent/pre-step', async (_payload, next) => {
      const decision = await next(); if (decision.kind === 'reject' || !decision.messages.length) return decision;
      this.jobs.assertCurrent(this.jobs.get(id)); return decision;
    });
    return { commit: () => this.jobs.assertCurrent(this.jobs.get(id)) };
  }
  attachMain(agentCtx) {
    // The normal user Agent remains host-owned. B7 admits its current job in
    // pre-step; this owner does not create another main conversation or inbox.
    const prompt = compilePrompt('main');
    agentCtx.systemPrompt.section({ name: 'arcfold:tree-main', order: 50, interpolate: false, text: prompt.text });
    agentCtx.on('agent/pre-step', async (payload, next) => {
      const decision = await next(); if (decision.kind === 'reject' || !decision.messages.length) return decision;
      const job = this.jobFor(payload.agent.session.id);
      if (job.role !== 'main' || job.trigger.nativeTurn !== payload.turn || job.status !== 'submitted') fail('MAIN_OWNER', 'Current native user turn lacks a submitted main owner');
      this.jobs.assertCurrent(job); return decision;
    });
  }
  async readEvents(sessionId, ownedHandle, history) {
    const live = this.host.sessions.get(sessionId);
    if (live && live !== ownedHandle?.agent.session) fail('LIVE_SESSION', 'Cannot recover another live native owner');
    const kept = history?.(sessionId);
    if (kept?.length) return kept;
    let reader;
    try { reader = await this.host.sessionPersistence.open(sessionId, 'read'); }
    catch (e) { if (e?.name === 'SessionPersistenceNotFoundError') return null; throw e; }
    try { return (await reader.read()).events; } finally { await reader.close(); }
  }
  #resultsFromEvents(job, events) {
    const mainStart = job.role === 'main' && events.find(e => e.type === 'turn/start' && e.data.turn === job.trigger.nativeTurn);
    const mainEnd = mainStart && events.find(e => e.type === 'turn/end' && e.data.turn === job.trigger.nativeTurn && e.seq > mainStart.seq);
    const own = events.find(e => e.type === 'user/message' && (job.role === 'main' ? mainStart && mainEnd && e.seq > mainStart.seq && e.seq < mainEnd.seq && e.data.source?.kind === 'user' : e.data.source?.jobId === job.id));
    if (!own) return null;
    const start = [...events].reverse().find(e => e.type === 'turn/start' && e.seq < own.seq), end = start && events.find(e => e.type === 'turn/end' && e.data.turn === start.data.turn && e.seq > own.seq);
    if (!end || job.role !== 'main' && !['completed', 'max-tokens'].includes(end.data.reason?.kind)) return null;
    const messages = events.filter(e => e.type === 'assistant/message' && e.seq > own.seq && e.seq < end.seq);
    const final = messages.at(-1)?.data.message;
    if (!final || final.content?.some(b => b.type === 'tool-call') && !(job.role !== 'main' && end.data.reason?.kind === 'max-tokens')) return null;
    return { final, start, end, own, events };
  }
  consume(id, events) {
    const job = this.jobs.get(id);
    const result = events && this.#resultsFromEvents(job, events);
    if (!result && events && job.role !== 'main' && !job.invocationIds.length) {
      const own = events.filter(e => e.type === 'user/message' && e.data.source?.jobId === job.id);
      const start = own.length === 1 && events.findLast(e => e.type === 'turn/start' && e.seq < own[0].seq);
      const end = start && events.find(e => e.type === 'turn/end' && e.data.turn === start.data.turn && e.seq > own[0].seq);
      if (end?.data?.reason?.kind === 'error' && matchesJobMessage(own[0].data, job.nativeMessage)
        && !events.some(e => e.type === 'assistant/message' && e.seq > start.seq && e.seq < end.seq))
        return this.jobs.failBeforeInvocation(id, { nativeLogRef: `${job.nativeSessionId}#${end.seq}`, eventsHash: digest(events), reason: end.data.reason.error?.message ?? 'Native request guard rejected before admission' });
    }
    if (!result && events && job.role !== 'main' && job.invocationIds.length) {
      const rejection = this.#providerFailure(job, events);
      if (rejection) return rejection.code === CONTEXT_REJECTED ? this.jobs.failRejected(id, rejection) : this.jobs.failProviderError(id, rejection);
    }
    if (!result) fail('RESULT_UNKNOWN', 'No complete durable native result for this exact job');
    if (!job.invocationIds.length) fail('INVOCATION_MISSING', 'A model result requires at least one guarded paid identity');
    for (const invocationId of job.invocationIds) {
      const invocation = this.jobs.repo.get('tree_invocations', invocationId), ledger = this.ledgerLookup(invocation.ledgerRequestId);
      const message = events.find(e => e.type === 'assistant/message' && e.seq > invocation.stepStartSeq && !events.some(s => s.type === 'step/start' && s.seq > invocation.stepStartSeq && s.seq < e.seq));
      if (!message || !ledger || !(nativeModel(job.modelConfig) ? nativeResponseComplete(ledger) : ledger.status === 'settled')) fail('USAGE_UNKNOWN', 'Every completed model step requires its own completed request record');
      this.jobs.invocationResult(invocationId, { state: 'result_received', usage: ledger.usage, resultHash: digest(message.data), nativeLogRef: `${job.nativeSessionId}#${message.seq}` });
    }
    this.jobs.receive(id, { message: { role: 'assistant', content: result.final.content }, nativeLogRef: `${job.nativeSessionId}#${result.end.seq}`, eventsHash: digest(events) });
    // A durable provider limit with a settled receipt is a known incomplete
    // result, including reasoning-only output. Preserve it and reject; never
    // parse a coincidentally closed prefix or automatically request more tokens.
    if (job.role !== 'main' && result.end.data.reason?.kind === 'max-tokens')
      return this.jobs.transition(id, 'invalid_output', { error: { code: 'OUTPUT_LIMIT', message: 'Provider reached the output limit before completing the final result' }, rawHash: digest(result.final) });
    return this.#finishReceived(id);
  }
  #finishReceived(id) {
    const validated = this.jobs.validate(id);
    return validated.status === 'validated' ? this.jobs.commit(id, this.applyResult) : validated;
  }
  // A known failure: the native turn carrying this job ended with a provider
  // error, produced no assistant output, and every
  // guarded request has a durable failed native record. Anything less stays
  // unknown. Native-model route only; metered accounting is unchanged.
  #providerFailure(job, events) {
    if (!nativeModel(job.modelConfig) || !['learning', 'consolidation'].includes(job.role)) return null;
    const own = events.filter(e => e.type === 'user/message' && e.data.source?.jobId === job.id); if (own.length !== 1) return null;
    const start = events.findLast(e => e.type === 'turn/start' && e.seq < own[0].seq);
    const end = start && events.find(e => e.type === 'turn/end' && e.data.turn === start.data.turn && e.seq > own[0].seq);
    const error = end?.data.reason?.kind === 'error' ? end.data.reason.error : null;
    if (!error || typeof error.code !== 'string' || !error.code) return null;
    const overload = error.code === 'CHATGPT_LEARNING_OVERLOADED';
    if (overload && (job.role !== 'learning' || job.input.outputProtocol !== 'episode-v1' ||
        !job.modelConfig.provider.startsWith('chatgpt-plan-') || job.invocationIds.length !== 1 ||
        !Number.isSafeInteger(error.providerRetryAfterMs) || error.providerRetryAfterMs <= 0 ||
        error.providerRetryAfterMs > 8640000000000000 - this.jobs.now() ||
        events.some(e => e.seq > start.seq && (e.type === 'tool/result' || e.type === 'assistant/message')))) return null;
    // A timeout or broken stream can still have been processed remotely.
    if (job.input.outputProtocol==='episode-v1' && !overload && ![CONTEXT_REJECTED,
        'CHATGPT_REQUEST_REJECTED','CHATGPT_PLAN_LIMIT','CHATGPT_PLAN_PERMISSION_REQUIRED',
        'CHATGPT_MODEL_UNAVAILABLE'].includes(error.code)) return null;
    const induction = job.role === 'consolidation';
    if (induction && !interruptedInduction(job, error.code)) return null;
    if (!matchesJobMessage(own[0].data, job.nativeMessage)) return null;
    if (events.some(e => e.type === 'assistant/message' && e.seq > start.seq && e.seq < end.seq)) return null;
    let receipt;
    for (const invocationId of job.invocationIds) {
      const invocation = this.jobs.repo.get('tree_invocations', invocationId), record = invocation && this.ledgerLookup(invocation.ledgerRequestId);
      if (overload) {
        receipt = record?.overload;
        if (!receipt || record.retryCount !== 0 || record.provider !== job.modelConfig.provider ||
            record.model !== job.modelConfig.model || invocation.allowedTools?.length !== 0 || receipt.delay !== error.providerRetryAfterMs || receipt.requestId !== (error.requestId ?? null) ||
            !error.message?.endsWith(' ' + receipt.responseId)) return null;
      }
      if ((induction || overload) && (!invocation || invocation.state === 'result_received' || record?.kind !== 'dsh-native-response-v1' ||
          record.requestId !== invocation.ledgerRequestId)) return null;
      if (!invocation || invocation.jobId !== job.id || invocation.nativeSessionId !== job.nativeSessionId || invocation.nativeTurn !== start.data.turn || record?.status !== 'failed' || record.finish !== 'error') return null;
    }
    return { nativeLogRef: `${job.nativeSessionId}#${end.seq}`, eventsHash: digest(events), code: error.code,
      ...(receipt ?? {}), message: String(error.message || 'Provider ended the request with an error').slice(0, 4096) };
  }
  run(id, { signal } = {}) {
    if (this.running.has(id)) return this.running.get(id); const promise = this.#run(id, signal); this.running.set(id, promise);
    void promise.finally(() => this.running.delete(id)).catch(() => {}); return promise;
  }
  async #run(id, signal) {
    let handle, deadline, onAbort;
    try {
      signal?.throwIfAborted();
      if (this.closed) fail('OWNER_CLOSED', 'Owner is closed'); let job = this.jobs.get(id);
      if (job.role === 'main') fail('MAIN_HOST_OWNED', 'Main stays in its existing native user Agent; use attachMain and consume');
      if (job.status === 'committed' || ['invalid_output', 'stale', 'cancelled', 'failed'].includes(job.status)) return job;
      if (job.status === 'queued') job = this.jobs.prepare(id);
      if (job.status === 'prepared' && !job.nativeMessage) job = this.jobs.bindMessage(id, this.createUserMessage({ source: { kind: 'arcfold/tree-job', jobId: job.id, role: job.role, inputHash: job.inputHash, origin: 'program' }, content: [{ type: 'text', text: canonicalJson(modelView(job.input)) }] }));
      const existing = await this.readEvents(job.nativeSessionId);
      if (job.status !== 'prepared') return this.consume(id, existing);
      if (existing?.some(e => e.type === 'user/message' && e.data.source?.jobId === id)) fail('RESULT_UNKNOWN', 'Prepared job already has native submission evidence; never resend');
      if (existing?.length) {
        const start = existing.findLast(e => e.type === 'turn/start'), end = existing.findLast(e => e.type === 'turn/end');
        if (start && (!end || end.seq < start.seq)) fail('RESULT_UNKNOWN', 'Previous native turn remains uncertain');
      }
      const config = job.modelConfig, options = { agentOptions: nativeModel(config) ? nativeAgentOptions(config) : { provider: config.provider, model: config.model, maxTokens: config.maxTokens, reasoningEffort: config.reasoningEffort }, setup: ctx => this.setup(ctx, id), meta: { agentPreset: config.preset, cwd: config.cwd } };
      // A log that exists but holds no events, as left by a host stop right
      // after creation, is resumed: creating it again would be refused.
      handle = existing ? await this.host.agents.resume({ ...options, resumeSessionId: job.nativeSessionId }) : await this.host.agents.create({ ...options, sessionId: job.nativeSessionId });
      // A prepared job may have an already-created native session on restart.
      // Its selection must still agree with the frozen request.
      if (existing && typeof handle.agent.model?.current === 'function') {
        const current = handle.agent.model.current();
        if (!current || ['provider', 'model', 'reasoningEffort'].some(key => (current[key] ?? null) !== (config[key] ?? null))) {
          if (typeof handle.agent.model.select !== 'function') fail('MODEL_SELECTION_UNAVAILABLE', 'Cannot apply the frozen background model to its native session');
          handle.agent.model.select({ provider: config.provider, model: config.model, ...(config.reasoningEffort == null ? {} : { reasoningEffort: config.reasoningEffort }) });
        }
      }
      signal?.throwIfAborted();
      this.handles.set(id, handle);
      if (await this.host.sessions.flush(handle.agent.session) !== true) fail('SESSION_NOT_DURABLE', 'Native session is not durably owned');
      this.jobs.submit(id);
      signal?.throwIfAborted();
      if (signal) {
        onAbort = () => handle.agent.cancel({ kind: 'user', message: 'Answer review ended' }, { keepInbox: false });
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (job.role === 'script_writer') deadline = this.timers.setTimeout(() => handle.agent.cancel({ kind: 'user', message: 'Writer reached its 120 second host limit' }, { keepInbox: false }), 120000);
      handle.agent.followup(projectJobMessage(this.messageFor(this.jobs.get(id)))); await handle.agent.whenIdle();
      signal?.throwIfAborted();
      const prefix = handle.agent.session.snapshotEvents();
      if (await this.host.sessions.flush(handle.agent.session) !== true) fail('RESULT_UNKNOWN', 'Native result flush failed');
      const durable = await this.readEvents(job.nativeSessionId, handle);
      if (!durable || digest(durable.slice(0, prefix.length)) !== digest(prefix)) fail('RESULT_UNKNOWN', 'Durable result differs from native observed prefix');
      const release = await this.beforeResult?.(this.jobs.get(id));
      try { signal?.throwIfAborted(); return this.consume(id, durable); }
      finally { release?.(); }
    } catch (e) {
      const job = this.jobs.get(id);
      if (['WORKER_BUSY', 'WRITER_BUSY', 'NODE_BUSY', 'NODE_ORDER', 'LEARNING_UNKNOWN', 'LEARNING_PAUSED'].includes(e.code)) throw e;
      if (TERMINAL_JOBS.includes(job.status)) return job;
      // Domain application is atomic. Keep a validated result recoverable when
      // an application error rolls the transaction back; it is already received.
      if (['result_received', 'validated'].includes(job.status)) return this.jobs.recordError(id, e);
      const state = e.code === 'JOB_STALE' ? 'stale' : job.status === 'queued' || job.status === 'prepared' && e.code !== 'RESULT_UNKNOWN' ? 'failed' : 'unknown';
      return this.jobs.transition(id, state, { error: { code: e.code ?? 'HOST_ERROR', message: e.message } });
    } finally { if (onAbort) signal.removeEventListener('abort', onAbort); if (deadline !== undefined) this.timers.clearTimeout(deadline); if (handle) await handle.dispose(); this.handles.delete(id); }
  }
  // history: durable logs the caller has just read in this same recovery. Many
  // unsettled jobs share one long conversation; without it each job read and
  // decompressed that whole file again.
  async recover(allowed = () => true, { history } = {}) {
    const results = [];
    const retired = this.jobs.repo.list('tree_jobs', j => j.role && !TERMINAL_JOBS.includes(j.status) && retiredJob(j));
    for (const job of retired) this.jobs.transition(job.id, 'stale', { error: { code: 'ROLE_RETIRED', message: 'This background job is no longer supported' } });
    for (const job of this.jobs.repo.list('tree_jobs', j => ['submitted', 'unknown', 'result_received', 'validated'].includes(j.status) && j.role && !retiredJob(j) && allowed(j))) {
      let events;
      try {
        events = await this.readEvents(job.nativeSessionId, undefined, history);
        results.push(this.consume(job.id, events));
      }
      catch (e) {
        const current = this.jobs.get(job.id);
        if (current.status === 'submitted' && e.code !== 'LIVE_SESSION') this.jobs.transition(job.id, 'unknown', { error: { code: e.code ?? 'HOST_ERROR', message: e.message } });
        const settled = e.code === 'RESULT_UNKNOWN' && this.#settleInterrupted(job.id, events ?? []);
        results.push(settled ? { id: job.id, status: settled.status, nodeId: settled.nodeIds[0], interrupted: settled.error } : { id: job.id, status: this.jobs.get(job.id).status, error: e.code ?? e.message });
      }
    } return results;
  }
  // A learning request interrupted when the host stopped: readable session, no
  // complete result, and either this job's input never became durable there or
  // the native log ended its turn as disposed without any answer. Any other
  // turn ending, or no ending, keeps the existing unknown protection.
  #settleInterrupted(id, events) {
    const job = this.jobs.get(id);
    if (job.role !== 'learning' || job.status !== 'unknown') return null;
    if (job.input?.outputProtocol==='episode-v1' && (job.invocationIds.length ||
        this.jobs.repo.list('tree_invocations',i=>i.jobId===id).length)) return null;
    const own = events.filter(e => e.type === 'user/message' && e.data.source?.jobId === id), end = own.length ? disposedWithoutAnswer(events, own) : null;
    if (own.length && !end) return null;
    return this.jobs.failInterrupted(id, { eventsHash: digest(events), ...(end ? { nativeLogRef: `${job.nativeSessionId}#${end.seq}` } : {}) });
  }
  async close() { this.closed = true; for (const handle of this.handles.values()) handle.agent.cancel({ kind: 'disposed' }, { keepInbox: true }); await Promise.allSettled([...this.running.values()]); }
}
