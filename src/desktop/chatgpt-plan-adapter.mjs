import { inductionPrompt } from '../tree/induction-prompt.mjs';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { LlmAdapter, LlmError, attributionHeaders, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import { createParser } from 'eventsource-parser';
import { validateNativeModelInput } from '../metered-transport.mjs';
import { validateResponsesInput } from '../openai-transport.mjs';
import { responsesUsage } from '../openai-receipt.mjs';
import { CHATGPT_PLAN_MODELS } from '../openai-models.mjs';

const providerPrefix = 'chatgpt-plan-';
const endpoint = 'https://api.openai.com/v1/responses';
const noRetry = resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'ChatGPT plan');
const replayVersion = 'arcfold-chatgpt-plan-v1';
const maxResponseBytes = 32 * 1024 * 1024;
const replyTimeoutMs = 120_000;
const longReplyTimeoutMs = 300_000;
const connectionRetryDelayMs = 250;
const diagnosticCodes = new Set([
  'EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT',
  'ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
  'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);
export const chatGPTPlanProvider = accountId => providerPrefix + accountId;
export const isChatGPTPlanProvider = provider => typeof provider === 'string' && provider.startsWith(providerPrefix);

export function wireRequest(options, sol) {
  if ((!sol && !CHATGPT_PLAN_MODELS.includes(options.model)) || options.temperature !== undefined || options.stop !== undefined
      || options.reasoningEffort !== undefined && options.reasoningEffort !== 'medium')
    throw new LlmError('此 ChatGPT 订阅模型无法使用当前请求参数。', 'CHATGPT_REQUEST_UNSUPPORTED');
  validateNativeModelInput(options);
  const input = [];
  if (options.system) input.push({ role: 'developer', content: options.system });
  const tools = (options.tools ?? []).map(({ name, description, parameters }) => ({
    type: 'function', name, description, parameters, strict: false,
  }));
  for (const message of options.messages) {
    const previousProvider = message.source?.provider;
    if (isChatGPTPlanProvider(previousProvider) && previousProvider !== options.provider)
      throw new LlmError('此对话包含另一个 ChatGPT 账号的回复。请用当前账号开启新对话。', 'CHATGPT_ACCOUNT_CHANGED');
    const replay = message.role === 'assistant' && previousProvider === options.provider
      && message.source.model === options.model ? message.source.replayState?.response : null;
    if (replay?.version === replayVersion && Array.isArray(replay.output) &&
        JSON.stringify(projectAssistantOutput(replay.output)) === JSON.stringify(message.content)) {
      input.push(...replay.output);
      continue;
    }
    if (message.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: message.source?.callId ?? message.toolCallId,
        output: message.content.map(({ text }) => text).join('\n') });
      continue;
    }
    for (const block of message.content) {
      if (block.type === 'tool-call') {
        input.push({ type: 'function_call', name: block.name, call_id: block.id, arguments: block.arguments });
      } else if (block.type === 'text') {
        input.push({ role: message.role === 'system' ? 'developer' : message.role, content: block.text });
      }
    }
  }
  // Request the full current set. DSH retains ownership of tools and their approval.
  if (tools.length) input.unshift({ type: 'additional_tools', role: 'developer', tools });
  validateResponsesInput(input);
  const payload = { model: options.model, input, stream: true, store: false,
    include: ['reasoning.encrypted_content'],
    ...(options.reasoningEffort ? { reasoning: { effort: options.reasoningEffort } } : {}) };
  return { payload, toolNames: new Set(tools.map(tool => tool.name)) };
}

export const planBodyLimit = 16 * 1024 * 1024;
function serializeRequest(payload, tier) {
  const body = JSON.stringify(tier ? { ...payload, service_tier: tier } : payload);
  if (Buffer.byteLength(body) > planBodyLimit)
    throw new LlmError('本轮内容超出 ChatGPT 订阅接入支持的大小。', 'CHATGPT_REQUEST_UNSUPPORTED');
  return body;
}

function remoteFailure(code, status, param, requestId, role) {
  // Keep structured identifiers only. Provider messages can contain prompt
  // fragments and must not reach the session log or UI.
  const safeCode = typeof code === 'string' && /^[a-z][a-z0-9_]{0,95}$/.test(code) ? code : null;
  const safeParam = typeof param === 'string' && /^[a-z][a-z0-9_.\[\]]{0,95}$/i.test(param) ? param : null;
  const safeId = typeof requestId === 'string' && /^req_[a-z0-9]{8,100}$/i.test(requestId) ? requestId : undefined;
  const detail = [status ? 'HTTP ' + status : null, safeCode, safeParam].filter(Boolean).join(' · ');
  const failure = (message, id) => new LlmError(detail ? message + '（' + detail + '）' : message,
    id, { status, requestId: safeId });
  if (status === 401 || status === 403 && code !== 'subscription_sharing_route_not_supported')
    return failure('ChatGPT 套餐权限当前不可用。请在 ChatGPT 设置中检查授权。', 'CHATGPT_PLAN_PERMISSION_REQUIRED');
  if (code === 'subscription_sharing_usage_unavailable')
    return failure('OpenAI 暂时无法确认套餐用量，请稍后重试。', 'CHATGPT_USAGE_UNAVAILABLE');
  if (status === 429 || code === 'subscription_sharing_usage_limit_exceeded')
    return failure('ChatGPT 套餐额度暂不可用。请在 ChatGPT 设置中查看额度后再发起。', 'CHATGPT_PLAN_LIMIT');
  if (status === 404 || code === 'model_not_found')
    return failure('此订阅模型当前不可用。请刷新可用模型并重新选择。', 'CHATGPT_MODEL_UNAVAILABLE');
  if (role === 'learning' && (status === 400 || status === 422) && code === 'context_length_exceeded')
    return failure('请求超过当前模型上下文。','CONTEXT_WINDOW_EXCEEDED');
  if (status === 400 || status === 422)
    return failure('OpenAI 拒绝了本轮请求的参数。', 'CHATGPT_REQUEST_REJECTED');
  if (status >= 500)
    return failure('OpenAI 订阅服务暂未完成请求。', 'CHATGPT_SERVICE_UNAVAILABLE');
  return failure('ChatGPT 订阅请求未完成。请检查模型和套餐权限。', 'CHATGPT_REQUEST_FAILED');
}

const transportDetail = cause => diagnosticCodes.has(cause?.code) ? '（' + cause.code + '）' : '';
const timedOut = receiving => new LlmError(
  (receiving ? '接收 ChatGPT 订阅回复超时' : '等待 ChatGPT 订阅回复超时') + '，结果未确认。', 'CHATGPT_RESPONSE_TIMEOUT');
const interrupted = (cause, stage = '') => {
  const detail = {
    'socket-data': '长连接已收到数据', 'socket-empty': '长连接尚未收到数据',
    'early-end': '未收到完整结束标记', 'incomplete': '服务端返回未完成',
    'read': '读取回复失败', 'cancel': '请求已取消',
  }[stage] ?? '';
  const event = ['socket-data', 'socket-empty'].includes(stage)
    ? ({ close: '连接关闭', error: '连接错误', frame: '消息收发失败' }[cause?.planEvent] ?? '') : '';
  const hint = [detail, event].filter(Boolean).join('，');
  return new LlmError('ChatGPT 订阅回复中断' + transportDetail(cause) +
    (hint ? '（' + hint + '）' : '') + '，本次调用的工具请求未执行，未自动重发。', 'CHATGPT_STREAM_INTERRUPTED');
};

function sendFailure(error) {
  if (error?.code === 'chatgpt_proxy_invalid') {
    return { failure: new LlmError('ChatGPT 订阅的本机代理配置无法使用。', 'CHATGPT_PROXY_INVALID') };
  }
  const cause = error?.cause ?? error;
  const code = cause?.code;
  if (cause?.planHandshakeReset === true && (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET')) {
    return { failure: new LlmError('建立 ChatGPT 订阅连接时被重置，本步请求尚未发送' +
      transportDetail(cause) + '。', 'CHATGPT_NETWORK_FAILED') };
  }
  const dnsFailure = cause?.syscall === 'getaddrinfo' && (code === 'EAI_AGAIN' || code === 'ENOTFOUND');
  // These errors describe socket setup, before the POST can go over that connection.
  // A reset, a response timeout, or missing headers alone cannot prove that.
  const connectFailure = code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ECONNREFUSED' && cause?.syscall === 'connect';
  const stage = dnsFailure ? '解析 ChatGPT 订阅服务地址失败'
    : connectFailure ? '建立 ChatGPT 订阅服务连接失败' : '未收到 ChatGPT 订阅服务的回复，结果未确认';
  return {
    failure: new LlmError(stage + transportDetail(cause) + '。', 'CHATGPT_NETWORK_FAILED'),
    retry: code === 'EAI_AGAIN' && dnsFailure || connectFailure,
  };
}
const malformed = (stage = 'output') => new LlmError(
  'ChatGPT 订阅返回了无法识别的结果（' + stage + '）。', 'CHATGPT_RESPONSE_INVALID');
const responseRequestId = headers => headers.get('x-request-id') ?? headers.get('x-oai-request-id');

function completedBlocks(response, toolNames) {
  if (!Array.isArray(response.output)) throw malformed();
  const callIds = new Set();
  return response.output.flatMap((item, outputIndex) => {
    if (item.type === 'reasoning') return [];
    if (item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)) {
      return item.content.map((part, contentIndex) => {
        const text = part.type === 'output_text' ? part.text : part.type === 'refusal' ? part.refusal : undefined;
        if (typeof text !== 'string') throw malformed();
        return { key: outputIndex + ':' + contentIndex, block: { type: 'text', text } };
      });
    }
    if (item.type !== 'function_call' || !toolNames.has(item.name) || item.namespace != null && item.namespace !== ''
        || typeof item.call_id !== 'string' || !item.call_id || callIds.has(item.call_id) || typeof item.arguments !== 'string')
      throw malformed();
    try {
      const argumentsObject = JSON.parse(item.arguments);
      if (!argumentsObject || typeof argumentsObject !== 'object' || Array.isArray(argumentsObject)) throw malformed();
    } catch { throw malformed(); }
    callIds.add(item.call_id);
    return [{ block: { type: 'tool-call', id: item.call_id, name: item.name, arguments: item.arguments } }];
  });
}

function projectAssistantOutput(items) {
  return items.flatMap(item => {
    if (item.type === 'reasoning') return [];
    if (item.type === 'function_call') return [{ type: 'tool-call', id: item.call_id, name: item.name, arguments: item.arguments }];
    if (item.type === 'message' && Array.isArray(item.content)) return item.content.map(part => ({ type: 'text', text: part.text }));
    return [null];
  });
}

function replayOutput(output) {
  return output.flatMap(item => {
    if (item.type === 'reasoning') {
      if (typeof item.encrypted_content !== 'string' || !item.encrypted_content) return [];
      return [{ type: 'reasoning', id: item.id, summary: item.summary ?? [], encrypted_content: item.encrypted_content }];
    }
    if (item.type === 'function_call') return [{ type: 'function_call', call_id: item.call_id, name: item.name,
      arguments: item.arguments, ...(typeof item.id === 'string' ? { id: item.id } : {}) }];
    return [{ type: 'message', role: 'assistant', ...(typeof item.id === 'string' ? { id: item.id } : {}),
      content: item.content.map(part => ({ type: 'output_text', text: part.type === 'refusal' ? part.refusal : part.text })) }];
  });
}

// Only the owner-validated induction prompt qualifies. History compaction
// may also run under the consolidation role.
function inductionDeadline() {
  const controller = new AbortController();
  const start = performance.now(), limit = start + 600_000;
  let due = start + longReplyTimeoutMs;
  function expire() {
    const remaining = due - performance.now();
    if (remaining <= 0) controller.abort(new DOMException('Deadline exceeded', 'TimeoutError'));
    else timer = setTimeout(expire, Math.ceil(remaining));
  }
  let timer = setTimeout(expire, longReplyTimeoutMs);
  return {
    signal: controller.signal,
    progress() {
      const now = performance.now();
      if (now >= due) return expire();
      due = Math.min(limit, Math.max(due, now + 60_000));
    },
    close() { clearTimeout(timer); },
  };
}

// Only the matching terminal failure of an output-free learning response
// establishes a retryable overload. A standalone error can precede a broken stream.
function overloadDelay(headers) {
  const delays = [];
  for (const [key, scale] of [['retry-after-ms', 1], ['retry-after', 1000]]) {
    const raw = headers?.[key];
    if (raw == null) continue;
    const ms = Math.ceil(Number(raw) * scale);
    if (!/^\d+(?:\.\d+)?$/.test(String(raw)) || !Number.isSafeInteger(ms) || ms > 8640000000000000 - Date.now()) throw malformed('retry-delay');
    delays.push(ms);
  }
  return Math.max(0, ...delays);
}

async function* responseChunks(response, model, toolNames, signal, requestedTier, progress, role) {
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  // Plan inference can return SSE without Content-Type. In that case the
  // stream must still pass the same event, model, terminal and usage checks.
  if (!response.body || contentType && contentType !== 'text/event-stream') throw malformed('content-type');
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let overload, failed, outputSeen = false;
  let identity, completed, bytes = 0, nextIndex = 0;
  const liveText = new Map();
  const pending = [];
  const textDelta = value => {
    if (!identity || !Number.isSafeInteger(value.output_index) || value.output_index < 0
        || !Number.isSafeInteger(value.content_index) || value.content_index < 0 || typeof value.delta !== 'string') throw malformed('text-delta');
    const key = value.output_index + ':' + value.content_index;
    if (!liveText.has(key)) {
      const index = nextIndex++;
      liveText.set(key, { index, parts: [] });
      pending.push({ type: 'block-start', index, blockType: 'text' });
    }
    const row = liveText.get(key);
    if (value.delta.length) progress?.();
    row.parts.push(value.delta);
    pending.push({ type: 'text-delta', index: row.index, text: value.delta });
  };
  const parser = createParser({ maxBufferSize: maxResponseBytes, onError: () => { throw malformed('event-stream'); }, onEvent(event) {
    let value;
    try { value = JSON.parse(event.data); } catch { throw malformed('event-json'); }
    if (completed || !value || typeof value.type !== 'string' || event.event && event.event !== value.type) throw malformed('event-type');
    if (identity && (value.response_id != null && value.response_id !== identity ||
        value.response?.id != null && value.response.id !== identity ||
        value.response?.model != null && value.response.model !== model)) throw malformed('response-identity');
    if (failed || (overload && value.type !== 'response.failed')) throw malformed('conflicting-terminal');
    if (value.type === 'error' || value.type === 'response.failed') {
      const detail = value.response?.error ?? value.error ?? value;
      const requestId = responseRequestId(response.headers);
      if (role !== 'learning' || detail.code !== 'server_is_overloaded')
        throw remoteFailure(detail.code, undefined, detail.param, requestId, role);
      if (!identity || outputSeen || !/^resp_[a-zA-Z0-9_-]{1,128}$/.test(identity) ||
          (value.error?.code != null && value.error.code !== detail.code) ||
          (value.code != null && value.code !== detail.code)) throw interrupted();
      const delay = Math.max(overloadDelay(detail.headers), overloadDelay(value.headers),
        overloadDelay({'retry-after-ms':response.headers.get('retry-after-ms'),'retry-after':response.headers.get('retry-after')}));
      if (value.type === 'error') {
        overload = { delay };
        return;
      }
      const r = value.response;
      if (r?.id !== identity || r.model !== model || r.status !== 'failed' ||
          r.error?.code !== detail.code || !Array.isArray(r.output) || r.output.length) throw interrupted();
      const providerRetryAfterMs = Math.max(delay, overload?.delay ?? 0) || 60000;
      failed = new LlmError('模型服务过载，本次研究请求未完成。响应编号 ' + identity,
        'CHATGPT_LEARNING_OVERLOADED', { providerRetryAfterMs, requestId: /^req_[a-z0-9]{8,100}$/i.test(requestId) ? requestId : undefined });
      return;
    }
    if (!['response.created','response.in_progress','response.metadata','response.completed'].includes(value.type) ||
        value.response?.output?.length) outputSeen = true;
    if (value.type === 'response.incomplete') throw interrupted(undefined, 'incomplete');
    if (value.type === 'response.created') {
      if (identity || typeof value.response?.id !== 'string' || !value.response.id || value.response.model !== model)
        throw malformed('created');
      identity = value.response.id;
    }
    if (value.type === 'response.output_text.delta') textDelta(value);
    if (value.type === 'response.completed') {
      if (!identity || value.response?.id !== identity || value.response.model !== model
          || value.response.status !== 'completed' || value.response.error != null) throw malformed('completed');
      completed = value.response;
    }
  } });
  try {
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      bytes += chunk.length;
      if (bytes > maxResponseBytes) throw malformed('size');
      parser.feed(decoder.decode(chunk, { stream: true }));
      for (const entry of pending.splice(0)) yield entry;
      if (completed) break;
    }
    parser.feed(decoder.decode());
  } catch (error) { throw error instanceof LlmError ? error : interrupted(error?.cause ?? error, error?.planStage ?? 'read'); }
  signal.throwIfAborted();
  if (failed) throw failed;
  if (!completed) throw interrupted(undefined, 'early-end');
  // Deliver tool calls only after a successful terminal event and recheck the entire output first.
  const blocks = completedBlocks(completed, toolNames);
  const output = replayOutput(completed.output);
  try { if (output.length) validateResponsesInput(output); }
  catch { throw malformed('replay'); }
  let usage;
  try { usage = responsesUsage(completed.usage); } catch { throw malformed('usage'); }
  const byKey = new Map(blocks.filter(row => row.key).map(row => [row.key, row.block]));
  for (const [key, { parts }] of liveText) {
    if (byKey.get(key)?.text !== parts.join('')) throw malformed('text-mismatch');
  }
  for (const { key, block } of blocks) {
    signal.throwIfAborted();
    const existing = liveText.get(key);
    const index = existing?.index ?? nextIndex++;
    if (!existing) yield { type: 'block-start', index, blockType: block.type };
    yield { type: 'block-end', index, block };
  }
  yield { type: 'usage', usage: { inputTokens: usage.promptTokens - usage.cachedTokens,
    outputTokens: usage.completionTokens, cacheReadTokens: usage.cachedTokens } };
  yield { type: 'finish', reason: { kind: blocks.some(row => row.block.type === 'tool-call') ? 'tool-calls' : 'stop' },
    // Only the validated final response can attest to the tier. Keep it out of model history.
    [Symbol.for('arcfold.chatgptPlanTier')]: { requested: requestedTier, reported: completed.service_tier },
    replayState: { response: { version: replayVersion, output } } };
}

export class ChatGPTPlanAdapter extends LlmAdapter {
  constructor({ session, assertRequest, fetcher = fetch, solConsolidation = false }) {
    super();
    this.solConsolidation = solConsolidation;
    this.session = session;
    this.assertRequest = assertRequest;
    this.fetcher = fetcher;
  }
  providerInfo(id) { return { id, name: 'ChatGPT 订阅' }; }
  providerRetryPolicy() { return noRetry; }
  async listModels(provider) {
    try {
      return (await this.session.models(provider.slice(providerPrefix.length)))
        .map(model => ({ provider, id: model.id, name: model.label, inputModalities: ['text'] }));
    } catch { return []; }
  }
  async resolveModel(provider, id) {
    if (!isChatGPTPlanProvider(provider) || (!CHATGPT_PLAN_MODELS.includes(id) && !(this.solConsolidation && id === 'gpt-6.2-sol')))
      throw new LlmError('所选模型尚未适配 ChatGPT 订阅。', 'CHATGPT_MODEL_UNAVAILABLE');
    return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 272000 },
      reasoning: { efforts: [{ id: 'medium', name: 'Medium' }], defaultEffort: 'medium' } };
  }
  async *stream(options) {
    if (!isChatGPTPlanProvider(options.provider)) throw remoteFailure('model_not_found');
    const accountId = options.provider.slice(providerPrefix.length);
    let dispatchedSession, deadline, extension, requestSignal, receiving = false, stage = 'input';
    try {
      const sol = this.solConsolidation && options.model === 'gpt-6.2-sol' && options.reasoningEffort === 'medium';
      const { payload, toolNames } = wireRequest(options, sol);
      stage = 'account';
      const request = (parentSignal, canRetry) => this.session.request(accountId, options.model, async (token, bound, sessionId, fast) => {
        stage = 'dispatch';
        dispatchedSession = sessionId;
        bound.throwIfAborted();
        let role, onSent;
        try { role = this.assertRequest(options, callback => { onSent = callback; }); } catch (error) {
          const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,70}$/.test(error.code) ? '（' + error.code + '）' : '';
          if (error?.code === 'MAIN_INPUT_GUARD') {
            // Only show known local guidance. Never surface arbitrary error text.
            const stale = error.message === '目标背景在发送前又有更新，本轮未发送。请点继续以重新准备。';
            throw new LlmError(stale ? '目标背景在发送前更新，这一步未发送。请点继续，使用最新背景。'
              : '当前回合、目标或原始消息未通过核对，这一步未发送。请确认当前目标后重试。', 'CHATGPT_LOCAL_REQUEST_REJECTED');
          }
          throw new LlmError('本机会话检查未通过，请求未发送。' + code, 'CHATGPT_LOCAL_REQUEST_REJECTED');
        }
        const history = role === 'history-compression';
        const useFast = (role === 'main' || history) && fast === true;
        if (sol && role !== 'consolidation') throw new LlmError('试验仅限后台整理。', 'CHATGPT_REQUEST_UNSUPPORTED');
        const tier = sol ? 'ultrafast' : useFast ? 'priority' : null;
        const body = serializeRequest(payload, tier);
        // The login registration spans conversations. Use only the verified main chat for cache affinity.
        const chatKey = role === 'main' && sessionId && typeof options.sessionId === 'string' && options.sessionId.trim()
          ? createHash('sha256').update(JSON.stringify(['arcfold-main-v1', accountId, sessionId, options.model, options.sessionId])).digest('hex')
          : undefined;
        // One deadline covers connection retries, delayed headers and the entire body.
        const long = history || role === 'main' || role === 'learning' || role === 'consolidation';
        if (!deadline && role === 'consolidation' && options.messages.filter(m => m.role === 'system')
            .flatMap(m => m.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n') === inductionPrompt) {
          extension = inductionDeadline();
          deadline = extension.signal;
        }
        deadline ??= AbortSignal.timeout(long ? longReplyTimeoutMs : replyTimeoutMs);
        const signal = requestSignal = AbortSignal.any([bound, deadline]);
        signal.throwIfAborted();
        let sent = false;
        try {
          const response = await this.fetcher(endpoint, { method: 'POST', redirect: 'error', body, signal,
            ...(role === 'main' && onSent ? { onSent() { sent = true; onSent(); } } : {}),
            headers: {
            ...(chatKey ? { 'session-id': chatKey } : {}),
            ...attributionHeaders(), Accept: 'text/event-stream', 'Content-Type': 'application/json', Authorization: 'Bearer ' + token,
          } });
          return { response, signal, role, requestedTier: tier ?? 'standard' };
        } catch (error) {
          signal.throwIfAborted();
          const { failure, retry } = sendFailure(error);
          if (canRetry && !sent && retry) return { signal, retry };
          throw failure;
        }
      }, parentSignal);
      let result = await request(options.signal, true);
      if (result.retry) {
        await delay(connectionRetryDelayMs, undefined, { signal: result.signal });
        result.signal.throwIfAborted();
        // The first request's account and deadline can still cancel the retry.
        result = await request(result.signal, false);
      }
      const { response, signal } = result;
      receiving = true;
      signal.throwIfAborted();
      if (!response.ok) {
        const content = await response.json().catch(() => null);
        throw remoteFailure(content?.error?.code ?? content?.code, response.status,
          content?.error?.param, responseRequestId(response.headers), result.role);
      }
      let replay;
      try {
        for await (const chunk of responseChunks(response, options.model, toolNames, signal, result.requestedTier, extension?.progress, result.role)) {
          if (chunk.type === 'finish') replay = chunk.replayState?.response?.output;
          yield chunk;
        }
      } finally { response.settlePlan?.(replay); }
    } catch (error) {
      if (deadline?.aborted && requestSignal?.reason === deadline.reason) throw timedOut(receiving);
      if (requestSignal?.aborted || options.signal?.aborted) throw interrupted(undefined, 'cancel');
      if (error instanceof LlmError) {
        if (dispatchedSession) await this.session.recordFailure?.(accountId, dispatchedSession, error.code);
        throw error;
      }
      if (typeof error?.code === 'string' && /^chatgpt_[a-z_]+$/.test(error.code)) throw new LlmError(error.message, error.code.toUpperCase());
      if (stage === 'input')
        throw new LlmError('本轮输入未通过订阅格式检查，请求未发送。', 'CHATGPT_REQUEST_UNSUPPORTED');
      if (stage === 'account') {
        if (typeof error?.message === 'string' && error.message.startsWith('atomic-write: timed out waiting for the writer lock at '))
          throw new LlmError('其他操作正在使用本机的 ChatGPT 账号信息，等待超时。本轮请求未发送，请稍后重试。', 'CHATGPT_ACCOUNT_BUSY');
        throw new LlmError('本机无法完成 ChatGPT 账号检查，本轮请求未发送。', 'CHATGPT_ACCOUNT_CHECK_FAILED');
      }
      if (receiving) throw malformed('response');
      throw new LlmError('ChatGPT 订阅请求结果未确认，未自动重发。', 'CHATGPT_REQUEST_FAILED');
    } finally {
      extension?.close();
    }
  }
}
