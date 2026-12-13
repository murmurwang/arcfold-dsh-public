import { setTimeout as delay } from 'node:timers/promises';
import { LlmAdapter, LlmError, attributionHeaders, resolveRetryPolicy } from '@deepseek-ai/dsh-llm';
import { createParser } from 'eventsource-parser';
import { validateNativeModelInput } from '../metered-transport.mjs';
import { validateResponsesInput } from '../openai-transport.mjs';
import { responsesUsage } from '../openai-receipt.mjs';
import { TREE_CONTEXT_SOURCE } from '../tree/host-context.mjs';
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

// Keep one reusable boundary before the first live, replaceable layer.
// The overview is normally extended in place by appending changes. Skip it
// when choosing a boundary so an early overview cannot pin it to turn one.
function historyBoundary(messages) {
  let candidate, bytes = 0;
  for (const message of messages) {
    if (message.source?.kind === TREE_CONTEXT_SOURCE) {
      if (message.source.componentKey !== 'global-overview') return candidate;
      continue;
    }
    for (const block of message.content) {
      if (block.type !== 'text') continue;
      bytes += Buffer.byteLength(block.text);
      // A size heuristic only. The provider checks the actual token minimum.
      if (bytes >= 4096 && message.role === 'user') candidate = block;
    }
  }
}

function wireRequest(options) {
  if (!CHATGPT_PLAN_MODELS.includes(options.model) || options.temperature !== undefined || options.stop !== undefined
      || options.reasoningEffort !== undefined && options.reasoningEffort !== 'medium')
    throw new LlmError('此 ChatGPT 订阅模型无法使用当前请求参数。', 'CHATGPT_REQUEST_UNSUPPORTED');
  validateNativeModelInput(options);
  const boundary = historyBoundary(options.messages);
  let marker;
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
        const item = { role: message.role === 'system' ? 'developer' : message.role, content: block.text };
        if (block === boundary && message.role === 'user' && !marker) marker = item;
        input.push(item);
      }
    }
  }
  // Request the full current set. DSH retains ownership of tools and their approval.
  if (tools.length) input.unshift({ type: 'additional_tools', role: 'developer', tools });
  validateResponsesInput(input);
  const payload = { model: options.model, input, stream: true, store: false,
    include: ['reasoning.encrypted_content'],
    ...(options.reasoningEffort ? { reasoning: { effort: options.reasoningEffort } } : {}) };
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > 16 * 1024 * 1024)
    throw new LlmError('本轮内容超出 ChatGPT 订阅接入支持的大小。', 'CHATGPT_REQUEST_UNSUPPORTED');
  // Only decorate a validated native text block. Never accept cache controls
  // from history or weaken the shared transport validator.
  let mainBody = body;
  if (marker) {
    marker.content = [{ type: 'input_text', text: marker.content, prompt_cache_breakpoint: { mode: 'explicit' } }];
    const marked = JSON.stringify({ ...payload, prompt_cache_options: { mode: 'implicit' } });
    if (Buffer.byteLength(marked) <= 16 * 1024 * 1024) mainBody = marked;
  }
  return { body, mainBody, toolNames: new Set(tools.map(tool => tool.name)) };
}

function remoteFailure(code, status, param, requestId) {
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
  if (status === 400 || status === 422)
    return failure('OpenAI 拒绝了本轮请求的参数。', 'CHATGPT_REQUEST_REJECTED');
  if (status >= 500)
    return failure('OpenAI 订阅服务暂未完成请求。', 'CHATGPT_SERVICE_UNAVAILABLE');
  return failure('ChatGPT 订阅请求未完成。请检查模型和套餐权限。', 'CHATGPT_REQUEST_FAILED');
}

const transportDetail = cause => diagnosticCodes.has(cause?.code) ? '（' + cause.code + '）' : '';
const timedOut = receiving => new LlmError(
  (receiving ? '接收 ChatGPT 订阅回复超时' : '等待 ChatGPT 订阅回复超时') + '，结果未确认。', 'CHATGPT_RESPONSE_TIMEOUT');
const interrupted = cause => new LlmError(
  'ChatGPT 订阅回复中断' + transportDetail(cause) + '，本次调用的工具请求未执行。', 'CHATGPT_STREAM_INTERRUPTED');

function sendFailure(error) {
  if (error?.code === 'chatgpt_proxy_invalid') {
    return { failure: new LlmError('ChatGPT 订阅的本机代理配置无法使用。', 'CHATGPT_PROXY_INVALID') };
  }
  const cause = error?.cause ?? error;
  const code = cause?.code;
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

async function* responseChunks(response, model, toolNames, signal) {
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  // Plan inference can return SSE without Content-Type. In that case the
  // stream must still pass the same event, model, terminal and usage checks.
  if (!response.body || contentType && contentType !== 'text/event-stream') throw malformed('content-type');
  const decoder = new TextDecoder('utf-8', { fatal: true });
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
    row.parts.push(value.delta);
    pending.push({ type: 'text-delta', index: row.index, text: value.delta });
  };
  const parser = createParser({ maxBufferSize: maxResponseBytes, onError: () => { throw malformed('event-stream'); }, onEvent(event) {
    let value;
    try { value = JSON.parse(event.data); } catch { throw malformed('event-json'); }
    if (completed || !value || typeof value.type !== 'string' || event.event && event.event !== value.type) throw malformed('event-type');
    if (value.type === 'error' || value.type === 'response.failed')
      throw remoteFailure(value.code ?? value.response?.error?.code, undefined,
        value.param ?? value.response?.error?.param, responseRequestId(response.headers));
    if (value.type === 'response.incomplete') throw interrupted();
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
  } catch (error) { throw error instanceof LlmError ? error : interrupted(error?.cause ?? error); }
  signal.throwIfAborted();
  if (!completed) throw interrupted();
  // Deliver tool calls only after a successful terminal event and recheck the entire output first.
  const blocks = completedBlocks(completed, toolNames);
  const output = replayOutput(completed.output);
  if (output.length) validateResponsesInput(output);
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
    replayState: { response: { version: replayVersion, output } } };
}

export class ChatGPTPlanAdapter extends LlmAdapter {
  constructor({ session, assertRequest, fetcher = fetch }) {
    super();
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
    if (!isChatGPTPlanProvider(provider) || !CHATGPT_PLAN_MODELS.includes(id))
      throw new LlmError('所选模型尚未适配 ChatGPT 订阅。', 'CHATGPT_MODEL_UNAVAILABLE');
    return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 272000 },
      reasoning: { efforts: [{ id: 'medium', name: 'Medium' }], defaultEffort: 'medium' } };
  }
  async *stream(options) {
    if (!isChatGPTPlanProvider(options.provider)) throw remoteFailure('model_not_found');
    const accountId = options.provider.slice(providerPrefix.length);
    let dispatchedSession, deadline, headerTimer, requestSignal, receiving = false;
    try {
      const { body, mainBody, toolNames } = wireRequest(options);
      const request = (parentSignal, canRetry) => this.session.request(accountId, options.model, async (token, bound, sessionId) => {
        dispatchedSession = sessionId;
        bound.throwIfAborted();
        let role;
        try { role = this.assertRequest(options); } catch (error) {
          const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,70}$/.test(error.code) ? '（' + error.code + '）' : '';
          throw new LlmError('本机会话检查未通过，请求未发送。' + code, 'CHATGPT_LOCAL_REQUEST_REJECTED');
        }
        // Both limits start on the first send and include any safe connection retry.
        if (!deadline) {
          const main = role === 'main';
          const long = main || role === 'learning' || role === 'consolidation';
          deadline = AbortSignal.timeout(long ? longReplyTimeoutMs : replyTimeoutMs);
          if (main) {
            const headers = new AbortController();
            headerTimer = setTimeout(() => headers.abort(new DOMException('Response headers timed out', 'TimeoutError')), replyTimeoutMs);
            headerTimer.unref?.();
            deadline = AbortSignal.any([deadline, headers.signal]);
          }
        }
        const signal = requestSignal = AbortSignal.any([bound, deadline]);
        signal.throwIfAborted();
        try {
          const response = await this.fetcher(endpoint, { method: 'POST', redirect: 'error', body: role === 'main' ? mainBody : body, signal, headers: {
            ...attributionHeaders(), Accept: 'text/event-stream', 'Content-Type': 'application/json', Authorization: 'Bearer ' + token,
          } });
          if (response.ok) clearTimeout(headerTimer);
          return { response, signal };
        } catch (error) {
          signal.throwIfAborted();
          const { failure, retry } = sendFailure(error);
          if (canRetry && retry) return { signal, retry };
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
          content?.error?.param, responseRequestId(response.headers));
      }
      yield* responseChunks(response, options.model, toolNames, signal);
    } catch (error) {
      if (deadline?.aborted && requestSignal?.reason === deadline.reason) throw timedOut(receiving);
      if (requestSignal?.aborted || options.signal?.aborted) throw interrupted();
      if (error instanceof LlmError) {
        if (dispatchedSession) await this.session.recordFailure?.(accountId, dispatchedSession, error.code);
        throw error;
      }
      if (typeof error?.code === 'string' && /^chatgpt_[a-z_]+$/.test(error.code)) throw new LlmError(error.message, error.code.toUpperCase());
      throw new LlmError('ChatGPT 订阅请求未完成。请检查当前连接、模型和授权状态。', 'CHATGPT_REQUEST_FAILED');
    } finally {
      clearTimeout(headerTimer);
    }
  }
}
