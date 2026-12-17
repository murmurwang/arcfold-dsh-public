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
        if (++failed === started) finish(error);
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

// Use a separate tunnel for each inference. Never fall back to direct or replay a POST.
export async function proxyPlanInference(uri, url, init) {
  const dispatcher = new ProxyAgent({ uri, requestTls: { allowH2: true, timeout: 22000 },
    factory: (origin, options) => new Client(origin, { ...options,
      connect: firstReadyTunnel(options.connect, init.signal) }),
    allowH2: true, pingInterval: 12_000, connections: 1 });
  try {
    return await undiciFetch(url, { ...init, dispatcher, redirect: 'error' });
  } finally {
    // Graceful close waits for the response body. Awaiting here would block streaming.
    void dispatcher.close().catch(() => dispatcher.destroy().catch(() => {}));
  }
}

function configuredPlanFetch(ctx, home) {
  try {
    const address = readFileSync(join(home, 'arcfold-chatgpt-plan', 'local-http-proxy'), 'utf8').trim();
    const target = URL.parse(address);
    if (target?.protocol !== 'http:' || target.hostname !== '127.0.0.1' || !target.port ||
        target.pathname !== '/' || target.username || target.password || target.search || target.hash)
      throw new Error('Invalid local ChatGPT proxy');
    const dispatcher = new ProxyAgent({ uri: target.href });
    ctx.effect(() => () => dispatcher.close(), 'Close the ChatGPT subscription connection');
    return (url, init) => url === 'https://api.openai.com/v1/responses' && init?.method === 'POST'
      ? proxyPlanInference(target.href, url, init)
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

export function installChatGPTPlan(ctx, home) {
  if (process.platform !== 'darwin') return;
  const fetcher = configuredPlanFetch(ctx, home);
  const oauth = createChatGPTPlanOAuth({ openBrowser, fetcher });
  return mountChatGPTPlan(ctx, {
    fetcher, session: createChatGPTPlanSession({ vault: createChatGPTPlanVault(home), oauth, fetcher }),
  });
}

export function mountChatGPTPlan(ctx, { session, fetcher }) {
  const host = ctx.root;
  let stateReady = false;
  let state = { selected: null, accounts: [], learning: null }, registration, llm, registered = [];
  const adapter = new ChatGPTPlanAdapter({ session: {
    async request(...args) {
      try { return await session.request(...args); }
      catch (error) {
        await refresh().catch(() => {});
        throw error;
      }
    },
    models: accountId => session.models(accountId, undefined, { directory: true }),
    async recordFailure(...args) { await session.recordFailure(...args); await refresh().catch(() => {}); syncRegistration(); },
  }, fetcher, assertRequest: options => {
    const runtime = host.get('arcfoldTreeRuntime');
    if (!runtime || !runtime.nativeModels) throw blocked();
    if (runtime.answerReview?.rewriteIdentity?.(options)) return;
    const identity = runtime.owner.assertRequest(options);
    const job = runtime.jobs.get(identity.metadata.treeJobId);
    if (!runtime.backgroundCanRun(job)) throw blocked();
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
  function backgroundSelection(source) {
    if (!stateReady) throw blocked();
    const selected = state.learning;
    if (!selected && !isChatGPTPlanProvider(source?.provider)) return source;
    if (!selected || selected.mode === 'paused') throw blocked();
    if (selected.mode === 'conversation') {
      if (isChatGPTPlanProvider(source?.provider)) throw blocked();
      return source;
    }
    if (selected.accountId && (active()?.id !== selected.accountId ||
        isChatGPTPlanProvider(source?.provider) && source.provider !== selected.provider)) throw blocked();
    return selected;
  }
  const canRunBackground = (selection, source) => {
    if (!stateReady) return false;
    if (!isChatGPTPlanProvider(selection?.provider) && !state.learning && !isChatGPTPlanProvider(source?.provider)) return true;
    try {
      const chosen = backgroundSelection(source);
      return chosen?.provider === selection?.provider && chosen?.model === selection?.model;
    } catch { return false; }
  };
  const runtime = () => host.get('arcfoldTreeRuntime');
  const service = Object.freeze({
    backgroundSelection, canRunBackground, isProvider: isChatGPTPlanProvider,
    reviewSelection(main, configured) {
      if (!state.learning && !isChatGPTPlanProvider(main.provider)) return configured;
      return backgroundSelection(main);
    },
    async status({ sessionId } = {}) {
      const current = await refresh(), mainDefault = host.get('agentDefaultModel')?.currentSelection();
      const chat = sessionId && runtime()?.mainAgents.get(sessionId);
      const main = sessionId ? chat?.model.current() : mainDefault;
      const learning = current.learning;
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
      const providers = llm.listProviders().filter(row => !isChatGPTPlanProvider(row.id));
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
    void refresh().catch(() => {});
    owner.effect(() => () => { registration?.(); registration = undefined; llm = undefined; registered = []; }, 'Retire ChatGPT subscription routes');
  });
  ctx.effect(() => () => session.close(), 'Stop ChatGPT subscription requests');
  ctx.provide('arcfoldChatGPTPlan', service);
  return service;
}
