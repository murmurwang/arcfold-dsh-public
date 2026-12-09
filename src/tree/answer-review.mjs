import { addAbortListener } from 'node:events';
import { canonicalJson, digest, fail, integer, recordedItemReads, shape, text } from './contracts.mjs';
import { nativeModel } from './native-models.mjs';
import { answerReviewPrompt } from './answer-review-prompt.mjs';

const TIMEOUT_MS = 60_000;
const DOCUMENT_BYTES = 32_000;

export function reviewModel(value) {
  if (value === null) return value;
  shape(value, ['provider', 'model', 'reasoningEffort']);
  text(value.provider, 'provider', 256);
  text(value.model, 'model', 256);
  if (value.reasoningEffort !== null) text(value.reasoningEffort, 'reasoningEffort', 256);
  return { ...value };
}

const originalText = chunks => chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'text')
  .map(chunk => chunk.block.text).join('\n');

export async function* reviewAnswerStream(stream, review, signal) {
  let buffering = true;
  const chunks = [];
  for await (const chunk of stream) {
    if (!buffering) { yield chunk; continue; }
    chunks.push(chunk);
    // Tool steps never wait for the review. Their stream, including any text
    // before the tool call, is replayed immediately and then passes through.
    if (chunk.type === 'block-start' && chunk.blockType === 'tool-call' || chunk.type === 'tool-call-delta') {
      buffering = false;
      yield* chunks;
      chunks.length = 0;
    }
  }
  if (!buffering) return;
  const terminal = chunks.at(-1);
  const valid = terminal?.type === 'finish' && terminal.reason.kind === 'stop' &&
    chunks.every(chunk => chunk.type !== 'block-end' || ['text', 'reasoning'].includes(chunk.block.type));
  const draft = valid ? originalText(chunks) : '';
  if (!draft.trim()) { yield* chunks; return; }

  signal?.throwIfAborted();
  const answer = await review(draft);
  signal?.throwIfAborted();
  if (answer === draft) { yield* chunks; return; }

  // Keep the draft provider usage and reasoning. The provider replay envelope
  // describes its original text, so only preserve it when that text survives.
  const indexes = new Set(chunks.filter(chunk => chunk.type === 'block-end' && chunk.block.type === 'text').map(chunk => chunk.index));
  const first = indexes.values().next().value;
  for (const chunk of chunks) {
    if (chunk.type === 'finish') yield { type: 'finish', reason: chunk.reason };
    else if (!indexes.has(chunk.index)) yield chunk;
    else if (chunk.type === 'block-start' && chunk.index === first) yield chunk;
    else if (chunk.type === 'block-end' && chunk.index === first) {
      yield { type: 'text-delta', index: first, text: answer };
      yield { ...chunk, block: { ...chunk.block, text: answer } };
    }
  }
}

function visibleConversation(messages) {
  return messages.flatMap(message => {
    if (message.role === 'user' && message.source?.kind !== 'user' || !['user', 'assistant'].includes(message.role)) return [];
    const parts = message.content.filter(block => block.type === 'text').map(block => block.text);
    return parts.length ? [{ role: message.role, text: parts.join('\n') }] : [];
  });
}

async function currentDocuments(agent, read, signal) {
  const events = agent.session.snapshotEvents();
  const turn = events.findLast(event => event.type === 'turn/start');
  const calls = new Map(), files = new Map();
  for (const event of events.slice((turn?.seq ?? events.length) + 1)) {
    if (event.type === 'tool/call' && ['read', 'edit', 'write'].includes(event.data.name)) calls.set(event.data.callId, event.data);
    if (event.type !== 'tool/result' || event.data.message?.isError) continue;
    const message = event.data.message, call = calls.get(message?.toolCallId);
    if (!call) continue;
    let path;
    try { path = JSON.parse(call.arguments).file_path; } catch { continue; }
    if (typeof path !== 'string' || !path.trim()) continue;
    if (call.name === 'read') {
      const content = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
      files.set(path, { path, content, readAt: event.seq, basis: '本轮读取结果，可能是节选' });
    } else {
      // A successful explicit tool write gives a path but no access to any
      // other files. Re-read just this path using the current sandbox.
      files.set(path, { path, editedAt: event.seq });
    }
  }
  let remaining = DOCUMENT_BYTES;
  const projected = [];
  for (const row of [...files.values()].reverse().slice(0, 12)) {
    signal.throwIfAborted();
    try {
      const content = row.editedAt ? await read(agent, row.path, signal, remaining) : row.content;
      if (typeof content !== 'string' || remaining <= 0) throw new Error('Missing current document');
      const bytes = Buffer.from(content);
      const truncated = bytes.length > remaining;
      const excerpt = new TextDecoder().decode(bytes.subarray(0, remaining), { stream: truncated });
      remaining -= Buffer.byteLength(excerpt);
      projected.push({ path: row.path, content: excerpt, version: digest(content),
        basis: row.basis ?? '本轮编辑后的当前文件', ...(truncated ? { truncated: true } : {}) });
    } catch {
      signal.throwIfAborted();
      projected.push({ path: row.path, unavailable: true });
    }
  }
  return projected;
}

function withDeadline(signal, run) {
  signal.throwIfAborted();
  let listener;
  const interrupted = new Promise((_, reject) => { listener = addAbortListener(signal, () => reject(signal.reason)); });
  return Promise.race([interrupted, run()]).finally(() => listener[Symbol.dispose]());
}

export class AnswerReview {
  constructor({ enabled, defaultModel, runtime, readDocument, catalog }) {
    Object.assign(this, { enabled, defaultModel, runtime, readDocument, catalog });
    this.replay = new Map();
    this.waiting = new Set();
    this.turnSettings = new Map();
  }

  settings() {
    return { available: this.enabled, ...this.runtime.repo.answerReviewSettings(this.defaultModel) };
  }

  async readSettings() {
    const settings = this.settings();
    if (!settings.available) return { available: false };
    let models = [];
    try { models = await this.catalog(); } catch { /* An unavailable provider does not disable the switch. */ }
    return { ...settings, models };
  }

  async saveSettings(payload, context) {
    if (!this.enabled) fail('ANSWER_REVIEW_DISABLED', '作答对照尚未启用');
    shape(payload, ['enabled', 'model', 'expectedRevision', 'requestId']);
    integer(payload.expectedRevision, 'settings revision', 0);
    text(payload.requestId, 'request id', 512);
    if (typeof payload.enabled !== 'boolean') fail('INVALID_FIELD', '对照开关必须是布尔值');
    const model = reviewModel(payload.model);
    const unchanged = canonicalJson(model) === canonicalJson(this.settings().model);
    if (model && (!unchanged || payload.enabled) && !(await this.catalog()).some(choice =>
      choice.provider === model.provider && choice.model === model.model && choice.efforts.includes(model.reasoningEffort)))
      fail('ANSWER_REVIEW_MODEL', '对照模型或思考强度不在当前可用目录中');
    context.signal.throwIfAborted();
    return this.runtime.repo.saveAnswerReviewSettings({ ...payload, model }, context.actor, this.defaultModel);
  }

  beginTurn(sessionId, nativeTurn) {
    if (!this.enabled || this.turnSettings.get(sessionId)?.nativeTurn === nativeTurn) return;
    this.turnSettings.set(sessionId, { nativeTurn, settings: this.settings() });
  }

  endTurn(sessionId) { this.turnSettings.delete(sessionId); }

  detach(sessionId) {
    this.endTurn(sessionId);
    this.replay.delete(sessionId);
    this.waiting.delete(sessionId);
  }

  suspendForReplay(sessionId) {
    if (!this.runtime.mainAgents.has(sessionId) || this.replay.has(sessionId))
      fail('ANSWER_REVIEW_REPLAY', 'Replay must identify an attached, unmarked main session');
    const token = Symbol();
    this.replay.set(sessionId, token);
    return () => { if (this.replay.get(sessionId) === token) this.replay.delete(sessionId); };
  }

  stream(request, next) {
    if (!this.enabled) return next();
    const { sessionId } = request;
    const agent = this.runtime.mainAgents.get(sessionId), entry = this.turnSettings.get(sessionId);
    if (!agent || !entry?.settings.enabled || this.replay.has(sessionId)) return next();
    const main = this.runtime.mainJob(sessionId, entry.nativeTurn);
    if (!main) return next();
    return reviewAnswerStream(next(), draft => this.revise(agent, request, main, entry.settings, draft), request.signal);
  }

  async revise(agent, request, main, settings, draft) {
    const { runtime } = this, sessionId = agent.session.id;
    if (agent.inbox.nextStep.some(message => message.source?.kind === 'user')) return draft;
    runtime.releaseMain(sessionId);
    const signal = AbortSignal.any([request.signal, runtime.shutdown.signal, AbortSignal.timeout(TIMEOUT_MS)].filter(Boolean));
    this.waiting.add(sessionId);
    try {
      const answer = await withDeadline(signal, async () => {
        const snapshot = runtime.builder.capture(sessionId);
        // The job object captured before the draft is streamed predates the
        // provider invocation. Read the current immutable call identities.
        const calls = new Set(runtime.jobs.get(main.id).invocationIds);
        const exposures = runtime.repo.list('tree_exposures', row => calls.has(row.invocationId) && !row.revoked);
        const scoped = exposures.filter(row => row.scopeEpoch === snapshot.scopeEpoch);
        const versions = [...scoped.flatMap(row => row.visibleItemVersions ?? row.itemVersions),
          ...scoped.flatMap(row => recordedItemReads(row).map(item => ({ ...item, read: true })))];
        const { items, sources, revisionSet } = runtime.builder.answerReviewItems(snapshot, versions);
        const review = { conversation: visibleConversation(request.messages), currentDocuments: await currentDocuments(agent, this.readDocument, signal),
          items, draft };
        const config = await runtime.answerReviewModelConfig(agent, main, settings.model, signal);
        const bytes = Buffer.byteLength(answerReviewPrompt) + Buffer.byteLength(canonicalJson(review));
        if (bytes + (config.maxTokens ?? 8192) + 1024 > (config.contextWindow ?? 128000))
          fail('ANSWER_REVIEW_CAPACITY', 'The complete review input exceeds the chosen model context');

        const release = await runtime.requestSlots.acquire(signal);
        try {
          signal.throwIfAborted();
          const turn = runtime.repo.get('tree_turns', snapshot.turnId);
          if (turn?.id !== main.trigger.turnId || turn.assignmentRevision !== snapshot.assignmentRevision)
            fail('ANSWER_REVIEW_SCOPE', 'Current turn changed before review');
          revisionSet['tree_turns:' + turn.id] = turn.revision;
          const input = { review, scope: { nodeIds: turn.nodeIds, treeRevision: snapshot.treeRevision },
            sources: [...sources, ...main.input.sources.map(source => ({ ref: source.ref }))], knownItems: [], allowedIds: {} };
          const job = runtime.jobs.enqueue({ role: 'answer_review', key: digest(['final-answer', main.id]),
            nodeIds: turn.nodeIds, input, revisionSet, config, trigger: { kind: 'final_answer', producerRole: 'program', turnId: turn.id, parentJobId: main.id } });
          const result = await runtime.owner.run(job.id, { signal });
          if (result.status !== 'committed') fail(result.error?.code ?? 'ANSWER_REVIEW_INCOMPLETE', 'No complete answer review');
          if (nativeModel(config) && result.invocationIds.some(id => runtime.repo.get('tree_invocations', id)?.nativeRequest?.usageStatus !== 'reported'))
            fail('ANSWER_REVIEW_USAGE', 'Answer review usage was not reported');
          runtime.jobs.assertCurrent(result);
          runtime.builder.assertCurrent(sessionId, snapshot);
          return result.validatedResult.decision === 'revise' ? result.validatedResult.answer : draft;
        } finally { release(); }
      });
      return answer;
    } catch (error) {
      request.signal?.throwIfAborted();
      runtime.shutdown.signal.throwIfAborted();
      runtime.diagnostic('answer_review_fallback', { code: error.code ?? error.name, message: '对照未采用，已交付初稿。' }, { sessionId, turnId: main.trigger.turnId });
      return draft;
    } finally { this.waiting.delete(sessionId); }
  }
}
