import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { createServer } from 'node:http';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const authorizeEndpoint = issuer + '/api/accounts/authorize';
const tokenEndpoint = issuer + '/api/accounts/oauth/token';
const callbackPath = '/auth/callback';
const dynamicClient = 'dynamic_agent_client';
const terminalGrants = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired',
  'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);
const planScopes = ['resource.invoke', 'chatgpt.tokens.use.direct'];
const scopes = ['openid', 'profile', 'email', 'offline_access', ...planScopes];

export const chatGPTPlanError = (code, message) => Object.assign(new Error(message), { code });
const rejected = () => chatGPTPlanError('chatgpt_identity_invalid', '无法验证 ChatGPT 登录身份，请重新登录。');
const random = () => randomBytes(32).toString('base64url');
const match = (actual, expected) => typeof actual === 'string' && Buffer.byteLength(actual) === Buffer.byteLength(expected)
  && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
const validClient = value => typeof value === 'string' && /^oaiapp_[A-Za-z0-9_-]+$/.test(value);
export const allowsPlan = session => Boolean(session?.accessToken && planScopes.every(scope => session.scopes.includes(scope)));

async function readJson(fetcher, url, options = {}) {
  let reply;
  try {
    reply = await fetcher(url, { ...options, redirect: 'error',
      signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000) });
    if (!reply.ok) {
      const body = url === tokenEndpoint ? await reply.json().catch(() => null) : null;
      const invalidGrant = terminalGrants.has(body?.error);
      if (invalidGrant) throw chatGPTPlanError('chatgpt_grant_invalid', 'ChatGPT 登录授权已失效，请重新登录。');
      throw new Error();
    }
    return await reply.json();
  } catch (error) {
    if (error.code === 'chatgpt_grant_invalid') throw error;
    throw chatGPTPlanError('chatgpt_auth_unavailable', '暂时无法连接 ChatGPT 登录服务，请稍后重试。');
  }
}

function tokenFields(value, previous) {
  const scope = typeof value?.scope === 'string' ? value.scope.split(/\s+/).filter(Boolean) : previous?.scopes ?? [];
  if (typeof value?.access_token !== 'string' || !/^[\x21-\x7e]+$/.test(value.access_token)
      || typeof value.token_type !== 'string' || value.token_type.toLowerCase() !== 'bearer' || !Number.isSafeInteger(value.expires_in)
      || value.expires_in <= 0 || !Number.isSafeInteger(value.expires_in * 1000 + Date.now()))
    throw rejected();
  const refreshToken = value.refresh_token ?? previous?.refreshToken;
  if (refreshToken !== undefined && (typeof refreshToken !== 'string' || !refreshToken)) throw rejected();
  return { accessToken: value.access_token, refreshToken, scopes: scope, expiresAt: Date.now() + value.expires_in * 1000 };
}

async function verifyIdentity(token, { clientId, nonce }, fetcher, signal) {
  if (typeof token !== 'string' || token.length > 65536) throw rejected();
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw rejected();
  let header, claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url'));
  } catch { throw rejected(); }
  if (header?.alg !== 'RS256' || typeof header.kid !== 'string') throw rejected();
  const jwks = await readJson(fetcher, issuer + '/.well-known/jwks.json', { signal });
  const keys = Array.isArray(jwks?.keys) ? jwks.keys.filter(key => key?.kid === header.kid
    && key.kty === 'RSA' && (!key.alg || key.alg === 'RS256') && (!key.use || key.use === 'sig')) : [];
  let valid = false;
  try {
    valid = keys.length === 1 && verify('RSA-SHA256', Buffer.from(parts.slice(0, 2).join('.')),
      createPublicKey({ key: keys[0], format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
  } catch { throw rejected(); }
  const aud = typeof claims?.aud === 'string' ? [claims.aud] : claims?.aud;
  if (!valid || claims?.iss !== issuer || !Array.isArray(aud) || !aud.includes(clientId)
      || ((aud.length > 1 || claims.azp !== undefined) && claims.azp !== clientId)
      || !Number.isSafeInteger(claims.exp) || claims.exp <= Date.now() / 1000
      || typeof claims.sub !== 'string' || !claims.sub || !match(claims.nonce, nonce)) throw rejected();
  return { subject: claims.sub, email: claims.email_verified === true && typeof claims.email === 'string' ? claims.email : null };
}

async function callbackListener(state, signal) {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers();
  // It may be cancelled before the browser has been launched.
  void promise.catch(() => {});
  const server = createServer((req, res) => {
    const url = new URL('http://127.0.0.1' + (req.url?.startsWith('/') ? req.url : '/'));
    const params = url.searchParams;
    const reply = (status, message) => {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer', 'Connection': 'close' });
      res.end(message);
    };
    if (req.method !== 'GET' || url.pathname !== callbackPath || params.getAll('state').length !== 1
        || !match(params.get('state'), state)) return reply(400, 'Invalid sign-in callback.');
    for (const key of ['code', 'client_id', 'error']) {
      if (params.getAll(key).length > 1) return reply(400, 'Invalid sign-in callback.');
    }
    if (params.has('error') || !params.get('code')) {
      reply(200, 'ChatGPT sign-in was not completed. Return to Arcfold.');
      reject(chatGPTPlanError('chatgpt_login_cancelled', 'ChatGPT 登录已取消或未授权。'));
    } else {
      reply(200, 'Return to Arcfold to confirm your account and permissions.');
      resolve({ code: params.get('code'), callbackClient: params.get('client_id') });
    }
  });
  await new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  const abort = () => reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  return { promise, uri: 'http://127.0.0.1:' + server.address().port + callbackPath,
    close() { signal.removeEventListener('abort', abort); server.close(); server.closeAllConnections(); } };
}

export function createChatGPTPlanOAuth({ fetcher = fetch, openBrowser }) {
  const exchange = (data, signal) => readJson(fetcher, tokenEndpoint, {
    method: 'POST', body: new URLSearchParams({ ...data, resource }), signal,
  });
  return Object.freeze({
    async signIn(hostId, account, signal) {
      const state = random(), nonce = random(), verifier = random();
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(180000)]);
      const callback = await callbackListener(state, bounded);
      try {
        const authorize = new URL(authorizeEndpoint);
        authorize.search = new URLSearchParams({ client_id: account?.clientId ?? dynamicClient,
          ...(account ? {} : { agent_name_hint: 'Arcfold' }), ext_agent_host_id: hostId, response_type: 'code',
          redirect_uri: callback.uri, scope: scopes.join(' '), resource, state, nonce, code_challenge_method: 'S256',
          code_challenge: createHash('sha256').update(verifier).digest('base64url') }).toString();
        bounded.throwIfAborted();
        await openBrowser(authorize.href);
        const { code, callbackClient } = await callback.promise;
        const clientId = account?.clientId ?? callbackClient;
        if (!validClient(clientId) || callbackClient !== null && callbackClient !== clientId) throw rejected();
        const value = await exchange({ grant_type: 'authorization_code', client_id: clientId,
          code, code_verifier: verifier, redirect_uri: callback.uri }, bounded);
        const identity = await verifyIdentity(value.id_token, { clientId, nonce }, fetcher, bounded);
        if (account && account.subject !== identity.subject) throw rejected();
        bounded.throwIfAborted();
        return { ...identity, clientId, ...tokenFields(value) };
      } finally { callback.close(); }
    },
    async refresh(session, signal) {
      return { ...session, ...tokenFields(await exchange({ grant_type: 'refresh_token', client_id: session.clientId,
        refresh_token: session.refreshToken }, signal), session) };
    },
    async revoke(session) {
      if (!session.refreshToken) return null;
      try {
        const settings = await readJson(fetcher, issuer + '/.well-known/openid-configuration');
        const endpoint = new URL(settings.revocation_endpoint);
        if (endpoint.origin !== issuer || endpoint.username || endpoint.password || endpoint.hash || endpoint.search) return false;
        const result = await fetcher(endpoint.href, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
          body: new URLSearchParams({ token: session.refreshToken, token_type_hint: 'refresh_token', client_id: session.clientId }) });
        return result.status === 200;
      } catch { return false; }
    },
  });
}
