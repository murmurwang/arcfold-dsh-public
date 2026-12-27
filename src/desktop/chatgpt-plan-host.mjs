import { ClaudePlanAdapter, claudeProvider } from './claude-plan.mjs';
import { trialHome, switchPolicy } from './claude-switch.mjs';
import { createHash } from 'node:crypto';
import { planContinuation } from './chatgpt-plan-continuation.mjs';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Client, ProxyAgent, fetch as undiciFetch } from 'undici';
import { ChatGPTPlanAdapter, chatGPTPlanProvider, isChatGPTPlanProvider } from './chatgpt-plan-adapter.mjs';
import { createChatGPTPlanOAuth, chatGPTPlanError } from './chatgpt-plan-oauth.mjs';
import { createChatGPTPlanSession } from './chatgpt-plan-session.mjs';
import { createChatGPTPlanVault } from './chatgpt-plan-vault.mjs';

const run = promisify(execFile);
const usageURL = 'https://chatgpt.com/settings/usage';
const blocked = () => chatGPTPlanError('chatgpt_background_paused', '后台学习已暂停，请在模型设置中选择并授权后台用量。');
const accountIdFormat = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
async function openBrowser(url) {
  try { await run('/usr/bin/open', [url], { timeout: 10000 }); }
  catch { throw chatGPTPlanError('chatgpt_browser_unavailable', '无法打开系统浏览器，请检查默认浏览器设置。'); }
}

// Race only the proxy CONNECT + TLS handshake. The Client owns the one
// HTTP request and can write it only to the single winning socket.
function firstReadyTunnel(connect, signal) {
  return (options, callback) => {
    let done = false, started = 0, failed = 0, stagger, deadline;
    let recovered = false, onlyResets = true;
    const controller = new AbortController();
    const finish = (error, socket) => {
      if (done) { socket?.destroy(); return; }
      done = true;
      clearTimeout(stagger);
      clearTimeout(deadline);
      signal?.removeEventListener('abort', cancel);
      controller.abort();
      callback(error, socket);
    };
    const cancel = () => finish(signal.reason ?? new Error('Cancelled'));
    const start = () => {
      if (done) return;
      started++;
      connect({ ...options, signal: controller.signal }, (error, socket) => {
        if (done) { socket?.destroy(); return; }
        if (!error) return finish(null, socket);
        // This connector has never handed a socket to the HTTP client.
        // A reset can precede the stagger, or close both racing handshakes.
        // Recover once here, never by replaying the HTTP request.
        const reset = error.code === 'ECONNRESET' || error.code === 'UND_ERR_SOCKET';
        onlyResets &&= reset;
        if (++failed !== started) return;
        if (onlyResets && !recovered && !signal?.aborted) {
          recovered = true;
          clearTimeout(stagger);
          start();
          return;
        }
        if (reset) {
          const failure = new Error('Subscription handshake reset', { cause: error });
          failure.code = error.code;
          failure.planHandshakeReset = true;
          return finish(failure);
        }
        finish(error);
      });
    };
    if (signal?.aborted) return cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    stagger = setTimeout(start, 4000);
    deadline = setTimeout(() => finish(Object.assign(new Error('Proxy handshake timed out'),
      { code: 'UND_ERR_CONNECT_TIMEOUT' })), 25000);
    start();
  };
}

// Only idle tunnels may be shared. Never replay a POST on a stale connection.
export function planTunnelPool(uri, { idleMs = 12000 } = {}) {
  let idle, closed = false;
  function retire(row) {
    if (!row) return;
    clearTimeout(row.timer);
    void row.agent.close().catch(() => row.agent.destroy().catch(() => {}));
  }
  function close() { closed = true; retire(idle); idle = undefined; }
  async function send(url, init) {
    if (closed || init.method !== 'POST') throw new Error('Unavailable inference transport');
    const { onSent, signal, ...request } = init;
    signal?.throwIfAborted();
    const auth = init.headers?.Authorization;
    const key = auth && idleMs ? createHash('sha256')
      .update(JSON.stringify([url, auth, init.headers['session-id']])).digest('hex') : null;
    let row = idle;
    idle = undefined;
    if (row) {
      clearTimeout(row.timer);
      if (!key || row.key !== key) { retire(row); row = undefined; }
    }
    if (!row) {
      row = { key };
      row.agent = new ProxyAgent({ uri, requestTls: { allowH2: true, timeout: 22000 },
        factory: (origin, options) => new Client(origin, { ...options, keepAliveTimeout: 15000,
          connect: (opts, cb) => firstReadyTunnel(options.connect, row.signal)(opts, cb) }),
        allowH2: true, pingInterval: 12000, connections: 1 });
    }
    row.signal = signal;
    let sent = false, released = false;
    const dispatcher = { dispatch(opts, handler) {
      const previous = handler.onRequestSent;
      handler.onRequestSent = function () {
        if (!sent) { sent = true; onSent?.(); }
        return previous?.call(this);
      };
      return row.agent.dispatch(opts, handler);
    } };
    function release(clean) {
      if (released) return;
      released = true;
      row.signal = undefined;
      if (!clean || !sent || !key || closed || idle || signal?.aborted) return retire(row);
      idle = row;
      row.timer = setTimeout(() => {
        if (idle === row) { idle = undefined; retire(row); }
      }, idleMs);
      row.timer.unref();
    }
    try {
      const res = await undiciFetch(url, { ...request, signal, dispatcher, redirect: 'error' });
      if (!key || !res.ok || !res.body) { release(false); return res; }
      const reader = res.body.getReader();
      return new Response(new ReadableStream({
        async pull(controller) {
          try {
            const part = await reader.read();
            if (part.done) { release(true); controller.close(); }
            else controller.enqueue(part.value);
          } catch (error) { release(false); controller.error(error); }
        },
        async cancel(reason) {
          // The parser stops at response.completed. Allow a bounded clean EOF,
          // without consuming another application event or delaying cancellation.
          if (reason !== undefined || signal?.aborted) { release(false); return reader.cancel(reason); }
          let timer;
          try {
            const end = await Promise.race([reader.read(), new Promise(resolve => {
              timer = setTimeout(() => resolve({ done: false }), 300);
            })]);
            release(end.done);
            if (!end.done) await reader.cancel();
          } catch { release(false); }
          finally { clearTimeout(timer); }
        },
      }, { highWaterMark: 0 }), { status: res.status, headers: res.headers });
    } catch (error) { release(false); throw error; }
  }
  return { send, close };
}

export function proxyPlanInference(uri, url, init) {
  return planTunnelPool(uri, { idleMs: 0 }).send(url, init);
}

function configuredPlanFetch(ctx, home, continuation) {
  try {
    const address = readFileSync(join(home, 'arcfold-chatgpt-plan', 'local-http-proxy'), 'utf8').trim();
    const target = URL.parse(address);
    if (target?.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port ||
        target.pathname !== '/' || target.username || target.password || target.search || target.hash)
      throw new Error('Invalid local ChatGPT proxy');
    const pool = planTunnelPool(target.href);
    ctx.effect(() => () => pool.close(), 'Close idle plan tunnels');
    const chain = continuation ? planContinuation(target.href, pool.send) : null;
    if (chain) ctx.effect(() => () => chain.close(), 'Close plan continuation');
    const dispatcher = new ProxyAgent({ uri: target.href });
    ctx.effect(() => () => dispatcher.close(), 'Close the ChatGPT subscription connection');
    return (url, init) => url === 'https://api.openai.com/v1/responses' && init?.method === 'POST'
      ? (chain ?? pool).send(url, init)
      : undiciFetch(url, { ...init, dispatcher });
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    // Leave the desktop usable, but do not silently switch an explicit route to direct.
    ctx.logger?.warn('ChatGPT 订阅的本机代理配置无法使用，请检查 local-http-proxy。');
    return async () => {
      throw chatGPTPlanError('chatgpt_proxy_invalid', 'ChatGPT 订阅的本机代理配置无法使用。');
    };
  }
}

// Per-desktop opt-ins survive replacement of the plugin packages.
export function historyPreferences(home) {
  try {
    const prefs = JSON.parse(readFileSync(join(home, 'arcfold-chatgpt-plan', 'history.json'), 'utf8'));
    return { fast: prefs?.fast === true, idle: prefs?.idle === true };
  } catch { return { fast: false, idle: false }; }
}

export function installChatGPTPlan(ctx, home, { continuation = false, solConsolidation = false } = {}) {
  if (process.platform !== 'darwin') return;
  const fetcher = configuredPlanFetch(ctx, home, continuation);
  const oauth = createChatGPTPlanOAuth({ openBrowser, fetcher });
  return mountChatGPTPlan(ctx, {
    claude: trialHome(home) ? switchPolicy({ defaults: () => ctx.root.get('agentDefaultModel')?.currentSelection() }) : null,
    fetcher, history: historyPreferences(home), solConsolidation, session: createChatGPTPlanSession({ vault: createChatGPTPlanVault(home), oauth, fetcher, solConsolidation }),
  });
}

export function mountChatGPTPlan(ctx, { session, fetcher, claude, runClaude, history = {}, solConsolidation = false }) {
  const host = ctx.root;
  let stateReady = false;
  let state = { selected: null, accounts: [], learning: null }, registration, llm, registered = [];
  const adapter = new ChatGPTPlanAdapter({ solConsolidation, session: {
    async request(...args) {
      try { return await session.request(...args); }
      catch (error) {
        await refresh().catch(() => {});
        throw error;
      }
    },
    models: accountId => session.models(accountId, undefined, { directory: true }),
    async recordFailure(...args) { await session.recordFailure(...args); await refresh().catch(() => {}); syncRegistration(); },
  }, fetcher, assertRequest: (options, onSent) => {
    const runtime = host.get('arcfoldTreeRuntime');
    if (!runtime || !runtime.nativeModels) throw blocked();
    if (runtime.answerReview?.rewriteIdentity?.(options)) return;
    const identity = runtime.owner.assertRequest(options);
    const job = runtime.jobs.get(identity.metadata.treeJobId);
    if (!runtime.backgroundCanRun(job)) throw blocked();
    if (history.fast === true && job.role === 'consolidation' && job.trigger?.nativeCompaction === true &&
        job.input?.nativeCompaction?.sessionId && options.model === 'gpt-6.3-astra') return 'history-compression';
    if (job.role === 'main') onSent?.(runtime.whenMainSent?.(options.sessionId));
    return job.role;
  } });
  function syncRegistration(notify = true) {
    if (!llm) return;
    const next = state.accounts.map(account => chatGPTPlanProvider(account.id));
    if (next.join() !== registered.join()) {
      if (registration) registration.replace(next);
      else if (next.length) registration = llm.registerAdapter(next, adapter);
      registered = next;
    }
    if (notify) for (const provider of registered) host.emit('llm/models-updated', provider);
  }
  async function refresh() {
    state = await session.status();
    syncRegistration(false);
    if (!stateReady) { stateReady = true; runtime()?.kick(); }
    return state;
  }
  const active = () => state.accounts.find(account => account.id === state.selected && account.planAuthorized && !account.blocked);
  function backgroundSelection(source, role) {
    if (!stateReady) throw blocked();
    const fromClaude = source?.provider === claudeProvider;
    const selected = fromClaude && (!state.learning || state.learning.mode === 'conversation')
      ? state.claudeLearning : state.learning;
    if (fromClaude && (!claude || selected?.mode !== 'plan' || !selected.accountId ||
      selected.provider !== chatGPTPlanProvider(selected.accountId))) throw blocked();
    if (!selected && !isChatGPTPlanProvider(source?.provider)) return source;
    if (!selected || selected.mode === 'paused') throw blocked();
    if (selected.mode === 'conversation') {
      if (isChatGPTPlanProvider(source?.provider)) throw blocked();
      return source;
    }
    if (selected.accountId && (active()?.id !== selected.accountId ||
        isChatGPTPlanProvider(source?.provider) && source.provider !== selected.provider)) throw blocked();
    if (!fromClaude && solConsolidation && role === 'consolidation' && selected.mode === 'plan' && selected.accountId &&
        selected.model === 'gpt-6.3-astra' && selected.provider === chatGPTPlanProvider(selected.accountId))
      return { ...selected, model: 'gpt-6.2-sol', reasoningEffort: 'medium' };
    return selected;
  }
  const canRunBackground = (selection, source, role) => {
    if (!stateReady) return false;
    if (selection?.provider === claudeProvider) return false;
    if (source?.provider !== claudeProvider && !isChatGPTPlanProvider(selection?.provider) && !state.learning && !isChatGPTPlanProvider(source?.provider)) return true;
    try {
      const chosen = backgroundSelection(source, role);
      return chosen?.provider === selection?.provider && chosen?.model === selection?.model;
    } catch { return false; }
  };
  const runtime = () => host.get('arcfoldTreeRuntime');
  const offered = new WeakMap();
  async function beforeTurn(agent, selected, signal) {
    claude.beforeTurn(agent, selected);
    if (selected?.provider !== claudeProvider) return;
    try {
      await refresh();
      if (state.learning?.mode === 'paused') return;
      const account = active();
      const provider = account && chatGPTPlanProvider(account.id);
      const model = provider && claude.defaultFor(provider);
      const key = JSON.stringify([provider, model, state.learning, state.claudeLearning]);
      if (offered.get(agent) === key) return;
      offered.set(agent, key);
      if (state.learning?.mode === 'plan' || state.claudeLearning || !account ||
          state.learning && state.learning.mode !== 'conversation' || !model) {
        backgroundSelection(selected, 'learning');
        return;
      }
      const available = await session.models(account.id, signal);
      if (!available.some(row => row.id === model)) throw blocked();
      signal.throwIfAborted();
      if (!claude.confirm('后台学习会把相关对话内容发送给 OpenAI，消耗 Codex 额度。使用当前账号的默认模型 ' +
        model + ' 吗？取消将保持学习挂起。')) return;
      await session.saveClaudeLearning({ mode: 'plan', provider, accountId: account.id, model,
        reasoningEffort: 'medium', contextWindow: 272000 }, signal);
      await refresh();
      runtime()?.kick();
    } catch {
      signal.throwIfAborted();
      claude.confirm('后台学习已挂起。请检查 Codex 账号、默认模型和额度，或在后台学习中指定 ChatGPT 订阅。');
    }
  }
  const service = Object.freeze({
    ...(claude ? { checkSwitch: claude.check, beforeTurn } : {}),
    idleHistory: history.idle === true,
    backgroundSelection, canRunBackground, isProvider: isChatGPTPlanProvider,
    reviewSelection(main, configured) {
      if (main.provider !== claudeProvider && !state.learning && !isChatGPTPlanProvider(main.provider)) return configured;
      return backgroundSelection(main);
    },
    async status({ sessionId } = {}) {
      const current = await refresh(), mainDefault = host.get('agentDefaultModel')?.currentSelection();
      const chat = sessionId && runtime()?.mainAgents.get(sessionId);
      const main = sessionId ? chat?.model.current() : mainDefault;
      const learning = main?.provider === claudeProvider && (!current.learning || current.learning.mode === 'conversation')
        ? current.claudeLearning ?? null : current.learning;
      return { ...current, learning, main: main ? { provider: main.provider, model: main.model } : null,
        activeAccount: active()?.id ?? null, usingPlan: isChatGPTPlanProvider(main?.provider),
        backgroundPaused: !canRunBackground(learning?.provider ? learning : main, main), usageURL };
    },
    async signIn({ accountId } = {}) {
      if (accountId !== undefined && (typeof accountId !== 'string' || !accountIdFormat.test(accountId))) throw blocked();
      // Poll status in the settings panel; the browser invocation never carries tokens.
      const task = session.signIn({ accountId });
      void task.catch(() => {}).finally(async () => { await refresh().catch(() => {}); syncRegistration(); runtime()?.kick(); });
      return { started: true };
    },
    cancel() { session.cancel(); return { cancelled: true }; },
    async disconnect() {
      const result = await session.disconnect();
      await refresh();
      syncRegistration();
      return result;
    },
    async resumeAfterLimit() {
      await refresh();
      await session.resumeAfterLimit(state.selected);
      await refresh();
      syncRegistration();
      runtime()?.kick();
      return { resumed: true };
    },
    async models() {
      await refresh();
      const account = active();
      if (!account) return [];
      return session.models(account.id);
    },
    async setSpeed(request, signal) {
      if (typeof request.accountId !== 'string' || !accountIdFormat.test(request.accountId)) throw blocked();
      return session.setSpeed(request, signal);
    },
    async apiModels() {
      if (!llm) return [];
      const providers = llm.listProviders().filter(row => !isChatGPTPlanProvider(row.id) && row.id !== claudeProvider);
      const groups = await Promise.allSettled(providers.map(async ({ id }) => (await llm.listModels(id))
        .map(model => ({ provider: id, model: model.id, label: model.name }))));
      return groups.flatMap(group => group.status === 'fulfilled' ? group.value : []);
    },
    async setChoices({ model, main, background, backgroundModel = model, apiProvider, apiModel }, signal) {
      if (typeof main !== 'boolean' || !['keep', 'plan', 'paused', 'conversation', 'api'].includes(background)
          || !main && background === 'keep') throw blocked();
      if (main && typeof model !== 'string' || background === 'plan' && typeof backgroundModel !== 'string') throw blocked();
      await refresh();
      const account = active(), defaults = main && host.get('agentDefaultModel');
      const usePlan = main || background === 'plan';
      if (main && !defaults || usePlan && !account) throw blocked();
      if (usePlan) {
        const available = await session.models(account.id, signal);
        if (main && !available.some(row => row.id === model)
            || background === 'plan' && !available.some(row => row.id === backgroundModel)) throw blocked();
      }
      signal?.throwIfAborted();
      const planSelection = selected => ({ provider: chatGPTPlanProvider(account.id), model: selected, reasoningEffort: 'medium' });
      const api = background === 'api' ? (await service.apiModels()).find(row => row.provider === apiProvider && row.model === apiModel) : null;
      if (background === 'api' && !api) throw blocked();
      if (background !== 'keep') {
        let next = { mode: background };
        if (background === 'plan') next = { ...next, ...planSelection(backgroundModel), accountId: account.id, contextWindow: 272000 };
        if (api) {
          const prepared = await host.llm.prepareCall({ provider: api.provider, model: api.model }, signal);
          next = { ...next, ...prepared.config, contextWindow: prepared.context?.contextWindow ?? null };
        }
        await session.saveLearning(next, signal);
      }
      try {
        if (main) {
          signal?.throwIfAborted();
          await defaults.saveSelection(planSelection(model));
        }
      } finally {
        await refresh();
        runtime()?.kick();
      }
      return { saved: true };
    },
    async manage() { await openBrowser(usageURL); return { opened: true }; },
  });
  ctx.inject(['llm'], owner => {
    llm = owner.llm;
    if (claude) {
      const route = new ClaudePlanAdapter(options => {
        const tree = runtime();
        if (!tree?.nativeModels) throw blocked();
        const identity = tree.owner.assertRequest(options);
        const job = tree.jobs.get(identity.metadata.treeJobId);
        if (job.modelConfig.provider !== claudeProvider || !['main','attribution'].includes(job.role) &&
            !(job.role === 'consolidation' && job.trigger?.nativeCompaction)) throw blocked();
        // Quota exhaustion stops learning, but does not change the owner of old messages.
        const origin = state.accounts.find(a => a.id === state.selected && a.signedIn && a.planAuthorized &&
          (!a.blocked || a.blocked === 'CHATGPT_PLAN_LIMIT'));
        return { account: origin && chatGPTPlanProvider(origin.id),
          sent: job.role === 'main' ? tree.whenMainSent?.(options.sessionId) : undefined };
      }, runClaude);
      const remove = llm.registerAdapter([claudeProvider], route);
      owner.effect(() => () => remove(), 'Retire Claude subscription route');
    }
    void refresh().catch(() => {});
    owner.effect(() => () => { registration?.(); registration = undefined; llm = undefined; registered = []; }, 'Retire ChatGPT subscription routes');
  });
  ctx.effect(() => () => session.close(), 'Stop ChatGPT subscription requests');
  ctx.provide('arcfoldChatGPTPlan', service);
  return service;
}
