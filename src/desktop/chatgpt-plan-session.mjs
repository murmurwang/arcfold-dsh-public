import { randomUUID } from 'node:crypto';
import { CHATGPT_PLAN_MODELS } from '../openai-models.mjs';
import { allowsPlan, chatGPTPlanError } from './chatgpt-plan-oauth.mjs';

const modelEndpoint = 'https://api.openai.com/v1/models';
const denied = () => chatGPTPlanError('chatgpt_plan_permission_required', '请在 ChatGPT 授权 Arcfold 使用套餐额度。');
const changed = () => chatGPTPlanError('chatgpt_account_changed', 'ChatGPT 账号或授权已变更，请重新发起本次请求。');
const refreshing = () => chatGPTPlanError('chatgpt_login_required', 'ChatGPT 登录已失效，请重新登录。');
const describeAccount = (id, account) => ({ id, email: account.email, signedIn: Boolean(account.accessToken),
  planAuthorized: allowsPlan(account), blocked: account.blocked ?? null });
const durableIdentity = ({ clientId, subject, email }) => ({ clientId, subject, email });

function fastSpeed(item) {
  const tier = Array.isArray(item.service_tiers) && item.service_tiers.find(row => row?.id === 'priority' || row?.id === 'fast');
  const match = typeof tier?.description === 'string' && /^(\d{1,2}(?:\.\d{1,2})?)\s*[x×]\s+speed\b/i.exec(tier.description.trim());
  if (match && Number(match[1]) > 1) return match[1];
  const fast = Array.isArray(item.additional_speed_tiers) && item.additional_speed_tiers.includes('fast');
  return tier || fast ? 'fast' : null;
}

export function createChatGPTPlanSession({ vault, oauth, fetcher = fetch, solConsolidation = false }) {
  let attempt, lastError, activeSession = new AbortController();
  let catalog = new Map(), latestListing;
  const invalidate = () => {
    activeSession.abort(changed());
    activeSession = new AbortController();
    catalog = new Map();
    latestListing = undefined;
  };

  async function signIn({ accountId } = {}) {
    if (attempt) throw chatGPTPlanError('chatgpt_login_pending', '已有一个 ChatGPT 登录窗口。');
    const operation = new AbortController();
    attempt = operation;
    lastError = null;
    try {
      const seed = await vault.transaction(current => {
        const account = accountId && current.accounts[accountId];
        if (accountId && !account) throw changed();
        return { account: account ? durableIdentity(account) : null, hostId: current.hostId, active: current.active,
          registration: current.active && current.accounts[current.active]?.sessionId };
      }, operation.signal);
      const signed = await oauth.signIn(seed.hostId, seed.account, operation.signal);
      await vault.transaction(async (current, save) => {
        operation.signal.throwIfAborted();
        if (current.active !== seed.active || (current.active && current.accounts[current.active]?.sessionId) !== seed.registration)
          throw changed();
        const id = accountId || Object.keys(current.accounts).find(id => current.accounts[id].clientId === signed.clientId
          && current.accounts[id].subject === signed.subject) || randomUUID();
        invalidate();
        current.accounts[id] = { ...signed, sessionId: randomUUID() };
        current.active = id;
        await save();
      }, operation.signal);
    } catch (error) {
      lastError = operation.signal.aborted ? 'chatgpt_login_cancelled' : error.code?.startsWith('chatgpt_') ? error.code : 'chatgpt_login_failed';
    } finally { attempt = undefined; }
  }

  async function authorized(accountId, operation, signal) {
    const live = activeSession;
    const bound = signal ? AbortSignal.any([signal, live.signal]) : live.signal;
    return vault.transaction(async (current, save) => {
      bound.throwIfAborted();
      if (!accountId || current.active !== accountId) throw changed();
      let account = current.accounts[accountId];
      if (!allowsPlan(account) || account.blocked === 'CHATGPT_PLAN_PERMISSION_REQUIRED') throw denied();
      if (account.blocked === 'CHATGPT_PLAN_LIMIT')
        throw chatGPTPlanError('chatgpt_plan_limit', 'ChatGPT 套餐额度已暂停。请查看用量后，在模型设置中重新启用。');
      if (account.expiresAt - Date.now() <= 60000) {
        if (!account.refreshToken) throw refreshing();
        try {
          account = await oauth.refresh(account, bound);
          current.accounts[accountId] = account;
          await save(); // A rotating refresh token must survive cancellation.
        } catch (error) {
          if (error.code !== 'chatgpt_grant_invalid') throw error;
          current.accounts[accountId] = durableIdentity(account);
          current.active = null;
          await save();
          invalidate();
          throw refreshing();
        }
      }
      bound.throwIfAborted();
      if (!allowsPlan(account)) throw denied();
      // Dispatch only while the selected account and its refresh token are current.
      return operation(account.accessToken, bound, account.sessionId, account.fastModels ?? {});
    }, bound);
  }

  async function models(accountId, signal, { directory = false } = {}) {
    return authorized(accountId, (token, bound, sessionId, fastModels) =>
      listAuthorized(accountId, token, bound, sessionId, fastModels, directory), signal);
  }

  async function listAuthorized(accountId, token, bound, sessionId, fastModels, directory) {
    // Only the desktop directory can reuse a listing. Authorization runs
    // first under the account lock, even on a hit. Reads never extend it.
    const prior = catalog.get(accountId);
    const age = Date.now() - prior?.listedAt;
    if (directory && sessionId && prior?.sessionId === sessionId && prior.models.length && age >= 0 && age < 60000)
      return prior.models.map(row => ({ ...row }));
    const listing = { accountId, sessionId };
    latestListing = listing;
    // A transient directory outage may keep the last display list visible.
    // Never extend its lifetime or grant permission to send from that list.
    const unavailable = () => {
      bound.throwIfAborted();
      if (latestListing !== listing) throw changed();
      if (prior) prior.displayOnly = true;
      const elapsed = Date.now() - prior?.listedAt;
      if (directory && sessionId && prior?.sessionId === sessionId && prior.models.length &&
          elapsed >= 0 && elapsed < 15 * 60000) return prior.models.map(row => ({ ...row }));
      throw chatGPTPlanError('chatgpt_models_unavailable', '暂时无法读取 ChatGPT 可用模型。');
    };
    if (prior && !directory) delete prior.listedAt;
    let response;
    try { response = await fetcher(modelEndpoint, { redirect: 'error',
      headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.any([bound, AbortSignal.timeout(15000)]) }); }
    catch { return unavailable(); }
    bound.throwIfAborted();
    if (listing !== latestListing) throw changed();
    if (response.status === 401 || response.status === 403) {
      catalog.delete(accountId);
      throw denied();
    }
    if (response.status === 408 || response.status === 429 || response.status >= 500) return unavailable();
    if (!response.ok) throw chatGPTPlanError('chatgpt_models_unavailable', '暂时无法读取 ChatGPT 可用模型。');
    const body = await response.json().catch(() => null);
    if (!Array.isArray(body?.models)) throw chatGPTPlanError('chatgpt_models_unavailable', 'ChatGPT 模型列表格式不可用。');
    bound.throwIfAborted();
    const seen = new Set();
    const models = body.models
      .filter(item => item?.visibility === 'list' && CHATGPT_PLAN_MODELS.includes(item.slug)
        && typeof item.display_name === 'string' && !seen.has(item.slug) && seen.add(item.slug))
      .map(item => {
        const speed = fastSpeed(item);
        return { id: item.slug, label: item.display_name,
          ...(speed ? { speed, fast: fastModels[item.slug] === speed } : {}) };
      });
    if (listing !== latestListing) throw changed();
    const sol = solConsolidation && body.models.some(item => item?.slug === 'gpt-6.2-sol' &&
      item.visibility === 'list' && Array.isArray(item.service_tiers) && item.service_tiers.some(t => t?.id === 'ultrafast'));
    catalog.set(accountId, { models, sessionId, listedAt: Date.now(), sol });
    return models.map(row => ({ ...row }));
  }

  return Object.freeze({
    signIn,
    async recordFailure(accountId, sessionId, code) {
      if (code === 'CHATGPT_MODEL_UNAVAILABLE') {
        if (latestListing?.accountId === accountId && latestListing.sessionId === sessionId) latestListing = undefined;
        if (catalog.get(accountId)?.sessionId === sessionId) catalog.delete(accountId);
        return;
      }
      if (!['CHATGPT_PLAN_LIMIT', 'CHATGPT_PLAN_PERMISSION_REQUIRED'].includes(code)) return;
      await vault.transaction(async (current, save) => {
        if (current.active !== accountId) return;
        const account = current.accounts[accountId];
        if (account.sessionId !== sessionId) return;
        current.accounts[accountId] = { ...account, blocked: code };
        await save();
        invalidate();
      }).catch(() => {});
    },
    async resumeAfterLimit(accountId) {
      await vault.transaction(async (current, save) => {
        if (current.active !== accountId || current.accounts[accountId].blocked !== 'CHATGPT_PLAN_LIMIT') throw changed();
        delete current.accounts[accountId].blocked;
        await save();
      });
    },
    async setSpeed({ accountId, model, speed, fast }, signal) {
      if (typeof fast !== 'boolean' || !CHATGPT_PLAN_MODELS.includes(model)) throw changed();
      await vault.transaction(async (current, save) => {
        signal?.throwIfAborted();
        const account = current.accounts[accountId], available = catalog.get(accountId);
        const row = available?.models.find(item => item.id === model);
        if (current.active !== accountId || !account || !allowsPlan(account) || account.blocked ||
            available?.sessionId !== account.sessionId || available.displayOnly || !row?.speed || row.speed !== speed) throw changed();
        account.fastModels = { ...account.fastModels };
        if (fast) account.fastModels[model] = speed;
        else delete account.fastModels[model];
        await save();
      }, signal);
      return { fast };
    },
    async saveClaudeLearning(selection, signal) {
      await vault.transaction(async (current, save) => {
        signal?.throwIfAborted();
        const account = current.accounts[current.active];
        if (current.active !== selection.accountId || !allowsPlan(account) || account.blocked ||
            current.learning && current.learning.mode !== 'conversation') throw changed();
        current.claudeLearning = selection;
        await save();
      }, signal);
    },
    async saveLearning(selection, signal) {
      await vault.transaction(async (current, save) => {
        signal?.throwIfAborted();
        if (selection?.accountId && (current.active !== selection.accountId || !allowsPlan(current.accounts[current.active]))) throw changed();
        delete current.claudeLearning;
        current.learning = selection;
        await save();
      }, signal);
    },
    cancel() { attempt?.abort(); },
    close() { attempt?.abort(); invalidate(); },
    async status() {
      if (vault.exists && !(await vault.exists())) return { signingIn: Boolean(attempt), error: lastError, selected: null, accounts: [], learning: null };
      return vault.transaction(current => ({
        signingIn: Boolean(attempt), error: lastError, selected: current.active,
        ...(current.claudeLearning ? { claudeLearning: current.claudeLearning } : {}),
        learning: current.learning ?? null, accounts: Object.entries(current.accounts).map(([id, account]) => describeAccount(id, account)),
      }));
    },
    models,
    async disconnect() {
      attempt?.abort();
      invalidate();
      const removed = await vault.transaction(async (current, save) => {
        if (!current.active) return null;
        const account = current.accounts[current.active];
        current.accounts[current.active] = durableIdentity(account);
        current.active = null;
        await save();
        return account;
      });
      return { disconnected: true, remoteRevoked: removed ? await oauth.revoke(removed) : null };
    },
    async request(accountId, model, send, signal) {
      const dispatched = await authorized(accountId, async (token, bound, sessionId, fastModels) => {
        // Recheck a negative or stale entry once, under this login's existing
        // lock. Never retry the message or use a display-only fallback to send.
        const lookup = () => {
          const entry = catalog.get(accountId);
          if (!entry || entry.sessionId !== sessionId || entry.displayOnly) return;
          return model === 'gpt-6.2-sol' && entry.sol ? { id: model } :
            entry.models.find(item => item.id === model);
        };
        let row = lookup();
        if (!row) {
          await listAuthorized(accountId, token, bound, sessionId, fastModels, false);
          bound.throwIfAborted();
          row = lookup();
          if (!row) throw chatGPTPlanError('chatgpt_model_unavailable', '当前账号最新的订阅列表不含此模型，本轮未发送。请重新选择模型。');
        }
        // Start the request under the account lock but never hold it while
        // waiting for headers. Observe rejection immediately, even if the
        // vault is still releasing its file lock when the send fails.
        const result = Promise.resolve(send(token, bound, sessionId, Boolean(row.speed && fastModels[model] === row.speed))).then(
          value => ({ value }), error => ({ error }));
        return { result };
      }, signal);
      const outcome = await dispatched.result;
      if ('error' in outcome) throw outcome.error;
      return outcome.value;
    },
  });
}
