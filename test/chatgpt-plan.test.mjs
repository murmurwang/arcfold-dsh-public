import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import test from 'node:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import { createChatGPTPlanVault } from '../src/desktop/chatgpt-plan-vault.mjs';
import { ChatGPTPlanAdapter, chatGPTPlanProvider } from '../src/desktop/chatgpt-plan-adapter.mjs';
import { createChatGPTPlanOAuth } from '../src/desktop/chatgpt-plan-oauth.mjs';
import { createChatGPTPlanSession } from '../src/desktop/chatgpt-plan-session.mjs';
import { chatGPTPlanRequest } from '../packages/method-ui/src/desktop-setup-host.mjs';

const issuer = 'https://auth.openai.com';
const clientId = 'oaiapp_synthetic';
const tokenURL = issuer + '/api/accounts/oauth/token';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-signing-key', alg: 'RS256', use: 'sig' };
const scope = 'openid profile email resource.invoke chatgpt.tokens.use.direct offline_access';
const syntheticToken = () => randomBytes(24).toString('base64url');
const tokenData = { access_token: syntheticToken(), token_type: 'Bearer', refresh_token: syntheticToken(), expires_in: 3600 };
const renewed = { ...tokenData, access_token: syntheticToken(), refresh_token: syntheticToken() };
function makeIdToken(claims) {
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = [encode({ alg: 'RS256', kid: jwk.kid }), encode({ iss: issuer, aud: clientId, sub: 'synthetic-subject',
    exp: Math.floor(Date.now() / 1000) + 600, ...claims })].join('.');
  return body + '.' + sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url');
}

function fixture({ oddIdentity, identityOnly, cancel, tiers } = {}) {
  let authorize, persisted = { active: null, accounts: {}, hostId: 'urn:uuid:00000000-0000-4000-8000-000000000001' };
  let lock = Promise.resolve(), exchanges = 0, refreshed = 0;
  const transactions = {
    transaction(action) {
      const next = lock.then(async () => {
        const state = structuredClone(persisted);
        return action(state, async () => { persisted = structuredClone(state); });
      });
      lock = next.catch(() => {});
      return next;
    },
  };
  const fetcher = async (url, init) => {
    assert.equal(init.redirect, 'error');
    if (url === tokenURL) {
      if (init.body.get('grant_type') === 'refresh_token') {
        refreshed++;
        assert.equal(init.body.get('refresh_token'), tokenData.refresh_token);
        return Response.json({ ...renewed, scope });
      }
      exchanges++;
      assert.equal(init.body.get('client_id'), clientId);
      assert.equal(init.body.get('resource'), 'https://api.openai.com/v1');
      assert.equal(init.body.get('redirect_uri'), authorize.searchParams.get('redirect_uri'));
      assert.equal(createHash('sha256').update(init.body.get('code_verifier')).digest('base64url'),
        authorize.searchParams.get('code_challenge'));
      return Response.json({ ...tokenData, scope: identityOnly ? 'openid profile' : scope,
        id_token: makeIdToken({ nonce: authorize.searchParams.get('nonce'), ...oddIdentity }) });
    }
    if (url === issuer + '/.well-known/jwks.json') return Response.json({ keys: [jwk] });
    if (url === issuer + '/.well-known/openid-configuration') return Response.json({ revocation_endpoint: issuer + '/revoke' });
    if (url === issuer + '/revoke') {
      assert.equal(init.body.get('token'), persisted.active ? tokenData.refresh_token : renewed.refresh_token);
      return new Response(null, { status: 200 });
    }
    assert.equal(url, 'https://api.openai.com/v1/models');
    return Response.json({ models: [
      { slug: 'unadapted-model', display_name: 'Excluded', visibility: 'list' },
      { slug: 'gpt-6.3-astra', display_name: 'Synthetic Astra 6.3', service_tiers: tiers, visibility: 'list' },
      { slug: 'gpt-6-astra', display_name: 'Dormant', visibility: 'hidden' },
      { slug: 'gpt-6.1-sol', display_name: 'Synthetic Sol', visibility: 'list' },
    ] });
  };
  const oauth = createChatGPTPlanOAuth({ fetcher, async openBrowser(url) {
    authorize = new URL(url);
    assert.equal(authorize.origin, issuer);
    assert.equal(authorize.searchParams.get('ext_agent_host_id'), persisted.hostId);
    assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
    const expectedState = authorize.searchParams.get('state');
    const callback = new URL(authorize.searchParams.get('redirect_uri'));
    assert.equal(callback.hostname, '127.0.0.1');
    assert.equal(callback.pathname, '/auth/callback');
    callback.search = new URLSearchParams({ state: 'wrong-state', code: 'ignored' }).toString();
    assert.equal((await fetch(callback)).status, 400);
    callback.search = new URLSearchParams({ state: expectedState, ...(cancel ? { error: 'access_denied' }
      : { code: 'synthetic-code', ...(authorize.searchParams.get('client_id') === 'dynamic_agent_client' ? { client_id: clientId } : {}) }) }).toString();
    assert.equal((await fetch(callback)).status, 200);
  } });
  const restart = () => createChatGPTPlanSession({ vault: transactions, oauth, fetcher });
  return { restart, get persisted() { return persisted; }, get exchanges() { return exchanges; }, get refreshed() { return refreshed; } };
}

test('validates sign-in, resumes after restart, serializes renewal and stops after sign-out', async () => {
  const f = fixture(), first = f.restart();
  await first.signIn();
  const status = await first.status(), accountId = status.selected;
  assert.equal(status.accounts[0].planAuthorized, true);
  for (const sensitive of [tokenData.access_token, tokenData.refresh_token, 'synthetic-subject'])
    assert.equal(JSON.stringify(status).includes(sensitive), false);
  assert.equal(f.exchanges, 1);
  const second = f.restart();
  assert.equal((await second.status()).selected, accountId);
  f.persisted.accounts[accountId].expiresAt = Date.now() - 1;
  const calls = await Promise.all([second.models(accountId), second.models(accountId)]);
  assert.deepEqual(calls[0], [{ id: 'gpt-6.3-astra', label: 'Synthetic Astra 6.3' }, { id: 'gpt-6.1-sol', label: 'Synthetic Sol' }]);
  assert.equal(f.refreshed, 1);
  assert.equal(await second.request(accountId, 'gpt-6.1-sol', token => token), renewed.access_token);
  assert.deepEqual(await second.disconnect(), { disconnected: true, remoteRevoked: true });
  await assert.rejects(second.request(accountId, 'gpt-6.1-sol', assert.fail), { code: 'chatgpt_account_changed' });
  assert.deepEqual(Object.keys(f.persisted.accounts[accountId]).sort(), ['clientId', 'email', 'subject']);
  await second.signIn({ accountId });
  assert.equal((await second.status()).selected, accountId);
});

test('cancellation and invalid identity never publish a login, and identity alone cannot invoke models', async () => {
  for (const [options, expected] of [[{ cancel: true }, 'chatgpt_login_cancelled'],
    [{ oddIdentity: { nonce: 'wrong' } }, 'chatgpt_identity_invalid'], [{ oddIdentity: { aud: 'wrong' } }, 'chatgpt_identity_invalid']]) {
    const f = fixture(options), session = f.restart();
    await session.signIn();
    const status = await session.status();
    assert.equal(status.selected, null);
    assert.equal(status.error, expected);
    assert.equal(f.exchanges, options.cancel ? 0 : 1);
  }
  const f = fixture({ identityOnly: true }), session = f.restart();
  await session.signIn();
  const status = await session.status();
  assert.ok(status.selected);
  assert.equal(status.accounts[0].planAuthorized, false);
  await assert.rejects(session.request(status.selected, 'gpt-6.1-sol', assert.fail),
    { code: 'chatgpt_plan_permission_required' });
});

test('a switched account cannot reuse the old route or let its in-flight request finish', async () => {
  const account = id => ({ clientId: 'oaiapp_' + id, subject: id, email: null, accessToken: id,
    expiresAt: Date.now() + 3600000, scopes: scope.split(' ') });
  let count = 0;
  const state = { active: null, accounts: {}, hostId: 'synthetic-host' };
  const session = createChatGPTPlanSession({ vault: { transaction: action => action(state, async () => {}) },
    oauth: { signIn: () => account('account-' + ++count) },
    fetcher: () => Response.json({ models: [{ visibility: 'list', slug: 'gpt-6.1-sol', display_name: 'Sol' }] }) });
  await session.signIn();
  const first = (await session.status()).selected;
  const signal = await session.request(first, 'gpt-6.1-sol', (token, signal) => { assert.equal(token, 'account-1'); return signal; });
  await session.signIn();
  const second = (await session.status()).selected;
  assert.notEqual(first, second);
  assert.equal(signal.aborted, true);
  await assert.rejects(session.request(first, 'gpt-6.1-sol', assert.fail), { code: 'chatgpt_account_changed' });
  assert.equal(await session.request(second, 'gpt-6.1-sol', token => token), 'account-2');
});

test('incomplete, disconnected and quota streams produce no tool calls and never retry', async () => {
  const model = 'gpt-6.1-sol', provider = chatGPTPlanProvider('synthetic');
  const started = { type: 'response.created', response: { id: 'resp_test', model } };
  const tool = { type: 'response.output_item.done', item: { type: 'function_call', name: 'write', call_id: 'call_test', arguments: '{}' } };
  const options = { model, provider, reasoningEffort: 'medium', maxTokens: 4096,
    messages: [{ role: 'system', content: [{ type: 'text', text: 'Synthetic instructions' }] },
      { role: 'user', content: [{ type: 'text', text: 'Synthetic task' }] }],
    tools: [{ name: 'write', description: 'Synthetic write tool', parameters: { type: 'object' } }] };
  for (const [outcome, code] of [[undefined, 'CHATGPT_STREAM_INTERRUPTED'],
    [{ type: 'response.incomplete' }, 'CHATGPT_STREAM_INTERRUPTED'],
    [{ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } }, 'CHATGPT_PLAN_LIMIT'],
    [404, 'CHATGPT_MODEL_UNAVAILABLE'], [403, 'CHATGPT_PLAN_PERMISSION_REQUIRED']]) {
    let sends = 0;
    const adapter = new ChatGPTPlanAdapter({
      session: { request: (id, selected, send) => { assert.equal(id, 'synthetic'); return send('test-only', new AbortController().signal); } },
      assertRequest: value => assert.equal(value, options),
      fetcher(url, init) {
        sends++;
        assert.equal(url, 'https://api.openai.com/v1/responses');
        assert.equal(init.headers.Authorization, 'Bearer test-only');
        const body = JSON.parse(init.body);
        assert.equal(body.store, false);
        assert.equal(body.stream, true);
        assert.equal(body.input[1].role, 'developer');
        assert.deepEqual(body.input[0].tools.map(tool => tool.name), ['write']);
        if (typeof outcome === 'number') return Response.json({}, { status: outcome });
        const events = [started, tool, ...(outcome ? [outcome] : [])].map(event => 'data: ' + JSON.stringify(event) + '\n\n');
        return new Response(events.join(''), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const chunks = [];
    await assert.rejects(async () => { for await (const chunk of adapter.stream(options)) chunks.push(chunk); }, { code });
    assert.deepEqual(chunks, []);
    assert.equal(sends, 1);
  }
});

test('browser methods only accept the owning local peer and the published settings fields', async () => {
  const signal = new AbortController().signal;
  const peer = { principal: { kind: 'owner' }, interactions: 'answer', signal };
  const calls = [];
  const host = { connection: { browserPeer: peer }, plan: { signIn: value => calls.push(value) } };
  await assert.rejects(chatGPTPlanRequest(host, 'planSignIn', {}, signal, { ...peer }));
  await assert.rejects(chatGPTPlanRequest(host, 'planSignIn', { accessToken: 'arbitrary' }, signal, peer));
  await chatGPTPlanRequest(host, 'planSignIn', {}, signal, peer);
  assert.deepEqual(calls, [{}]);
});

test('holds subscription tokens in an encrypted owner-only vault across independent instances', { skip: process.platform !== 'darwin' }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'arcfold-plan-vault-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const key = randomBytes(32), keyForInstallation = async () => Buffer.from(key);
  const vault = createChatGPTPlanVault(home, keyForInstallation);
  const access = syntheticToken(), refresh = syntheticToken();
  assert.equal(await vault.exists(), false);
  const hostId = await vault.transaction(async (state, save) => {
    state.accounts.synthetic = { accessToken: access, refreshToken: refresh };
    await save();
    return state.hostId;
  });
  assert.match(hostId, /^urn:uuid:/);
  const filename = join(home, 'arcfold-chatgpt-plan', 'vault');
  const encrypted = await readFile(filename);
  assert.equal(encrypted.includes(access) || encrypted.includes(refresh), false);
  assert.equal((await stat(filename)).mode & 0o777, 0o600);
  const restarted = createChatGPTPlanVault(home, keyForInstallation);
  assert.deepEqual(await restarted.transaction(current => [current.hostId, current.accounts.synthetic.refreshToken]),
    [hostId, refresh]);
  const wrongInstallation = createChatGPTPlanVault(home, async () => randomBytes(32));
  await assert.rejects(wrongInstallation.transaction(assert.fail), { code: 'chatgpt_vault_unavailable' });
});

test('confirmed quota and permission errors block further requests until an explicit recovery', async () => {
  const f = fixture(), session = f.restart();
  await session.signIn();
  const { selected } = await session.status();
  const sessionId = await session.request(selected, 'gpt-6.1-sol', (_token, _signal, id) => id);
  await session.recordFailure(selected, sessionId, 'CHATGPT_PLAN_LIMIT');
  await assert.rejects(f.restart().request(selected, 'gpt-6.1-sol', assert.fail), { code: 'chatgpt_plan_limit' });
  await session.resumeAfterLimit(selected);
  assert.equal(await session.request(selected, 'gpt-6.1-sol', (_token, _signal, id) => id), sessionId);
  await session.recordFailure(selected, sessionId, 'CHATGPT_PLAN_PERMISSION_REQUIRED');
  await assert.rejects(session.request(selected, 'gpt-6.1-sol', assert.fail), { code: 'chatgpt_plan_permission_required' });
  await session.signIn({ accountId: selected });
  await session.recordFailure(selected, sessionId, 'CHATGPT_PLAN_PERMISSION_REQUIRED');
  assert.equal(await session.request(selected, 'gpt-6.1-sol', token => token), tokenData.access_token);
});

test('Astra 6.3 uses the subscription transport and preserves sanitized upstream rejections', async () => {
  const model = 'gpt-6.3-astra', provider = chatGPTPlanProvider('synthetic');
  let called = 0;
  const adapter = new ChatGPTPlanAdapter({ session: {request: (_a, _m, send) => send('synthetic', new AbortController().signal)},
    assertRequest() {}, fetcher(url, request) {
      called += 1;
      assert.equal(url, 'https://api.openai.com/v1/responses');
      assert.equal(JSON.parse(request.body).model, model);
      const body = {error: {code:'subscription_sharing_unsupported_capability', param:'tools[0].type', message:'SYNTHETIC PRIVATE PROMPT'}};
      return Response.json(body, {status:400, headers:{'x-request-id':'req_012345678901'}});
    } });
  assert.equal((await adapter.resolveModel(provider, model)).id, model);
  await assert.rejects(async () => {
    for await (const _ of adapter.stream({provider, model, reasoningEffort:'medium',
      messages:[{role:'user',content:[{type:'text',text:'synthetic'}]}]})) {}
  }, error => error.code === 'CHATGPT_REQUEST_REJECTED' && error.failure.status === 400 &&
    error.failure.requestId === 'req_012345678901' && error.message.includes('tools[0].type') &&
    !error.message.includes('SYNTHETIC PRIVATE PROMPT'));
  assert.equal(called, 1);
});

test('plan SSE without a Content-Type still requires a completed response with usage', async () => {
  const model = 'gpt-6.3-astra', provider = chatGPTPlanProvider('synthetic');
  const id = 'resp_test';
  const events = [
    { type: 'response.created', response: { id, model } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'ready' },
    { type: 'response.completed', response: { id, model, status: 'completed', error: null,
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ready' }] }],
      usage: { input_tokens: 6, input_tokens_details: { cached_tokens: 0 },
        output_tokens: 2, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 8 },
    } },
  ];
  const frame = event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n';
  for (const [sequence, headers, error] of [
    [events, {}, null],
    [events, { 'content-type': 'text/html' }, 'CHATGPT_RESPONSE_INVALID'],
    [events.slice(0, 1), {}, 'CHATGPT_STREAM_INTERRUPTED'],
  ]) {
    const adapter = new ChatGPTPlanAdapter({
      session: { request: (_a, _m, send) => send('synthetic', new AbortController().signal) },
      assertRequest() {},
      fetcher: () => new Response(new TextEncoder().encode(sequence.map(frame).join('')), { headers }),
    });
    const chunks = [];
    const read = async () => {
      for await (const chunk of adapter.stream({ provider, model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'synthetic' }] }] })) chunks.push(chunk);
    };
    if (error) {
      await assert.rejects(read, { code: error });
      assert.deepEqual(chunks, []);
      continue;
    }
    await read();
    assert.equal(chunks.find(row => row.type === 'block-end').block.text, 'ready');
    assert.equal(chunks.find(row => row.type === 'usage').usage.inputTokens, 6);
    assert.equal(chunks.at(-1).reason.kind, 'stop');
  }
});

const networkOptions = {
  provider: chatGPTPlanProvider('synthetic'),
  model: 'gpt-6.3-astra',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'Synthetic task' }] }],
  tools: [{ name: 'write', description: 'Synthetic write', parameters: { type: 'object' } }],
};
const temporaryDns = { code: 'EAI_AGAIN', syscall: 'getaddrinfo' };
const transportError = cause => new TypeError('synthetic private request', { cause });
const drain = async (adapter, options, onChunk = () => {}) => {
  for await (const chunk of adapter.stream(options)) onChunk(chunk);
};

function completedPlanResponse(id, output, model = networkOptions.model) {
  const events = [
    { type: 'response.created', response: { id, model } },
    { type: 'response.completed', response: { id, model, status: 'completed', output,
      usage: { input_tokens: 6, input_tokens_details: { cached_tokens: 0 },
        output_tokens: 2, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 8 } } },
  ];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

test('main shares the five minute total deadline even without headers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('synthetic deadline', 'TimeoutError')), ms);
    return controller.signal;
  });
  const entered = Promise.withResolvers();
  let sends = 0;
  const adapter = new ChatGPTPlanAdapter({
    session: { request: (_account, _model, send) => send('synthetic', new AbortController().signal) },
    assertRequest: () => 'main',
    fetcher(_url, { signal }) {
      sends++;
      entered.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    },
  });
  const checked = assert.rejects(drain(adapter, networkOptions),
    { code: 'CHATGPT_RESPONSE_TIMEOUT', message: /等待 ChatGPT 订阅回复超时/ });
  const signal = await entered.promise;
  t.mock.timers.tick(299_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  await checked;
  assert.equal(sends, 1);
});

for (const role of ['learning', 'main']) test(role + ' can finish after two minutes and times out at five without a resend', async t => {
  const headersAt = role === 'main' ? 150_000 : 30_000;
  const reply = await completedPlanResponse('resp_learning',
    [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ready' }] }]).arrayBuffer();
  for (const finish of ['complete', 'timeout', 'cancel']) {
    await t.test(finish, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      t.mock.method(AbortSignal, 'timeout', ms => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException('synthetic deadline', 'TimeoutError')), ms);
        return controller.signal;
      });
      const entered = Promise.withResolvers();
      const account = new AbortController();
      let sends = 0;
      const adapter = new ChatGPTPlanAdapter({
        session: { request: (_account, _model, send) => send('synthetic', account.signal) },
        assertRequest: () => role,
        fetcher(_url, { signal }) {
          sends++;
          const body = new ReadableStream({ start(controller) {
            signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
            if (finish === 'complete') setTimeout(() => {
              controller.enqueue(new Uint8Array(reply));
              controller.close();
            }, 175_000);
          } });
          entered.resolve(signal);
          return new Promise(resolve => setTimeout(() => resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } })), headersAt));
        },
      });
      const chunks = [];
      const result = drain(adapter, networkOptions, chunk => chunks.push(chunk));
      const checked = finish === 'complete' ? result : assert.rejects(result,
        finish === 'cancel' ? { code: 'CHATGPT_STREAM_INTERRUPTED' } :
        { code: 'CHATGPT_RESPONSE_TIMEOUT', message: /接收 ChatGPT 订阅回复超时/ });
      const signal = await entered.promise;
      t.mock.timers.tick(headersAt);
      await new Promise(setImmediate);
      const lastBeforeTerminal = finish === 'complete' ? 174_999 : 299_999;
      t.mock.timers.tick(lastBeforeTerminal - headersAt);
      assert.equal(signal.aborted, false);
      assert.deepEqual(chunks, []);
      if (finish === 'cancel') account.abort();
      else t.mock.timers.tick(1);
      await checked;
      assert.equal(sends, 1);
      if (finish === 'complete') assert.equal(chunks.at(-1).reason.kind, 'stop');
    });
  }
});

test('a pre-send failure retries only the current model call under the same deadline', async t => {
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    deadlines.push(ms);
    return new AbortController().signal;
  });
  const attempts = [];
  let authorizations = 0, guards = 0, toolExecutions = 0;
  const adapter = new ChatGPTPlanAdapter({
    session: { request(_account, _model, send, signal) {
      authorizations++;
      return send('synthetic', signal ?? new AbortController().signal);
    } },
    assertRequest() { guards++; return 'main'; },
    fetcher(_url, { body }) {
      attempts.push(body);
      if (attempts.length === 1) return completedPlanResponse('resp_first',
        [{ type: 'function_call', name: 'write', call_id: 'call_test', arguments: '{}' }]);
      if (attempts.length === 2) throw transportError(temporaryDns);
      return completedPlanResponse('resp_second',
        [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ready' }] }]);
    },
  });
  let tool;
  await drain(adapter, networkOptions, chunk => {
    if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
      tool = chunk.block;
      toolExecutions++;
    }
  });
  const messages = [...networkOptions.messages, { role: 'assistant', content: [tool] },
    { role: 'tool', toolCallId: tool.id, content: [{ type: 'text', text: 'written' }] }];
  const chunks = [];
  await drain(adapter, { ...networkOptions, messages }, chunk => chunks.push(chunk));
  assert.equal(chunks.find(chunk => chunk.type === 'block-end').block.text, 'ready');
  assert.equal(chunks.filter(chunk => chunk.type === 'usage').length, 1);
  assert.equal(attempts.length, 3);
  assert.equal(attempts[1], attempts[2]);
  assert.equal(toolExecutions, 1);
  assert.equal(authorizations, 3);
  assert.equal(guards, 3);
  assert.deepEqual(deadlines, [300_000, 300_000]);
});

test('network diagnostics are selected from safe codes, with a single retry for proven pre-send errors', async () => {
  const cases = [
    [temporaryDns, 'EAI_AGAIN', '解析', 2],
    [{ code: 'UND_ERR_CONNECT_TIMEOUT' }, 'UND_ERR_CONNECT_TIMEOUT', '建立', 2],
    [{ code: 'ENOTFOUND', syscall: 'getaddrinfo' }, 'ENOTFOUND', '解析', 1],
    [{ code: 'ECONNRESET', syscall: 'read' }, 'ECONNRESET', '结果未确认', 1],
    [{ code: 'UND_ERR_HEADERS_TIMEOUT' }, 'UND_ERR_HEADERS_TIMEOUT', '结果未确认', 1],
    [{ code: 'SYNTHETIC_SECRET_CODE' }, '', '结果未确认', 1],
  ];
  for (const [cause, safeCode, stage, expectedSends] of cases) {
    let sends = 0;
    const adapter = new ChatGPTPlanAdapter({
      session: { request: (_account, _model, send) => send('synthetic', new AbortController().signal) },
      assertRequest() {},
      fetcher() {
        sends++;
        throw transportError({ ...cause, address: 'private.example', token: 'synthetic private token' });
      },
    });
    await assert.rejects(drain(adapter, networkOptions), error => {
      assert.equal(error.code, 'CHATGPT_NETWORK_FAILED');
      assert.ok(error.message.includes(stage));
      if (safeCode) assert.ok(error.message.includes(safeCode));
      assert.doesNotMatch(JSON.stringify(error) + error.message, /synthetic private|private\.example|SYNTHETIC_SECRET_CODE/);
      return true;
    });
    assert.equal(sends, expectedSends);
  }
});

test('cancellation, deadline and permission are honored before a retry', async t => {
  for (const stop of ['cancel', 'timeout', 'permission']) {
    await t.test(stop, async t => {
      const caller = new AbortController();
      const deadline = new AbortController();
      t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
      const attempted = Promise.withResolvers();
      let sends = 0, checks = 0;
      const adapter = new ChatGPTPlanAdapter({
        session: { request: (_account, _model, send, signal) => send('synthetic', signal) },
        assertRequest() {
          if (++checks === 2 && stop === 'permission') throw new Error('synthetic private permission');
        },
        fetcher() {
          sends++;
          attempted.resolve();
          throw transportError(temporaryDns);
        },
      });
      const code = { cancel: 'CHATGPT_STREAM_INTERRUPTED', timeout: 'CHATGPT_RESPONSE_TIMEOUT',
        permission: 'CHATGPT_LOCAL_REQUEST_REJECTED' }[stop];
      const checked = assert.rejects(drain(adapter, { ...networkOptions, signal: caller.signal }), { code });
      await attempted.promise;
      await nextTick();
      if (stop === 'cancel') caller.abort();
      if (stop === 'timeout') deadline.abort(new DOMException('synthetic timeout', 'TimeoutError'));
      await checked;
      assert.equal(sends, 1);
      assert.equal(checks, stop === 'permission' ? 2 : 1);
    });
  }
});

test('a connection reset after partial streamed output is reported without redispatching or releasing tools', async () => {
  const encoder = new TextEncoder();
  const events = [
    { type: 'response.created', response: { id: 'resp_partial', model: networkOptions.model } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'partial' },
    { type: 'response.output_item.done', item: { type: 'function_call', name: 'write', call_id: 'call_test', arguments: '{}' } },
  ];
  let sends = 0;
  const adapter = new ChatGPTPlanAdapter({
    session: { request: (_account, _model, send) => send('synthetic', new AbortController().signal) },
    assertRequest() {},
    fetcher() {
      sends++;
      return new Response((async function* () {
        yield encoder.encode(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
        throw transportError({ code: 'ECONNRESET', syscall: 'read' });
      })(), { headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const chunks = [];
  await assert.rejects(drain(adapter, networkOptions, chunk => chunks.push(chunk)),
    { code: 'CHATGPT_STREAM_INTERRUPTED', message: /回复中断.*ECONNRESET/ });
  assert.deepEqual(chunks.map(chunk => chunk.type), ['block-start', 'text-delta']);
  assert.equal(sends, 1);
});

test('subscription requests preserve history without unsupported cache parameters', async () => {
  const requests = [];
  let role = 'main';
  const adapter = new ChatGPTPlanAdapter({
    session: { request: (_account, _model, send) => send('synthetic', new AbortController().signal) },
    assertRequest: () => role,
    fetcher(_url, { body }) {
      const request = JSON.parse(body);
      requests.push(request);
      const param = ['prompt_cache_options', 'prompt_cache_breakpoint'].find(key => body.includes('"' + key + '":'));
      if (param) return Response.json({ error: { code: 'invalid_parameter', param } }, { status: 400 });
      return completedPlanResponse('resp_history', [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ready' }] },
      ], request.model);
    },
  });
  const user = (text, key) => ({ role: 'user', content: [{ type: 'text', text }],
    ...(key ? { source: { kind: 'arcfold/tree-context', componentKey: key } } : {}) });
  const prefix = [user('overview', 'global-overview'), user('synthetic history '.repeat(400)), user('stable')];
  const messages = [...prefix, user('current', 'node:goal'), user('later')];
  const original = structuredClone(messages);
  const send = async (history, model = networkOptions.model) => {
    const chunks = [];
    await drain(adapter, { ...networkOptions, messages: history, model }, chunk => chunks.push(chunk));
    assert.equal(chunks.filter(chunk => chunk.type === 'usage').length, 1);
    return requests.at(-1);
  };
  const first = await send(messages);
  assert.deepEqual(first.input.slice(1), messages.map(message => ({ role: 'user', content: message.content[0].text })));
  assert.deepEqual(messages, original);
  const call = { type: 'tool-call', id: 'call_test', name: 'write', arguments: '{}' };
  const next = await send([...messages, { role: 'assistant', content: [call] },
    { role: 'tool', toolCallId: call.id, content: [{ type: 'text', text: 'written' }] }]);
  assert.deepEqual(next.input.slice(0, first.input.length), first.input);
  assert.equal(next.input.at(-1).output, 'written');
  for (const model of ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.3-astra']) {
    const updated = await send([...prefix, user('updated', 'turn-authority:goal')], model);
    assert.deepEqual(updated.input.slice(0, 4), first.input.slice(0, 4));
  }
  for (const history of [prefix, [user('short'), user('current', 'node:goal')], messages.slice(3)]) {
    assert.doesNotMatch(JSON.stringify(await send(history)), /prompt_cache/);
  }
  for (role of ['learning', 'consolidation', undefined]) {
    const unmarked = await send(messages);
    assert.doesNotMatch(JSON.stringify(unmarked), /prompt_cache/);
    assert.equal(unmarked.input[3].content, 'stable');
  }
  assert.equal(requests.length, 11);
});

test('a pending response does not block another dispatch, status or sign-out', async () => {
  const f = fixture(), session = f.restart();
  await session.signIn();
  const id = (await session.status()).selected;
  await session.models(id);
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const slow = session.request(id, networkOptions.model, (_token, signal) => {
    started.resolve(signal);
    return pending.promise;
  });
  const signal = await started.promise;
  let sends = 0;
  const fast = session.request(id, networkOptions.model, () => ++sends);
  try {
    await nextTick();
    assert.equal(sends, 1);
    assert.equal(await fast, 1);
    assert.equal((await session.status()).selected, id);
    await session.disconnect();
    assert.ok(signal.aborted);
  } finally {
    pending.resolve();
    await Promise.allSettled([slow, fast]);
  }
});

test('a local lock timeout is distinct from a dispatched request and leaks no path', async () => {
  let sends = 0;
  const adapter = new ChatGPTPlanAdapter({
    session: { request: async () => { throw new Error('atomic-write: timed out waiting for the writer lock at /private/synthetic/vault.lock'); } },
    assertRequest() {}, fetcher() { sends++; },
  });
  await assert.rejects(drain(adapter, networkOptions), error =>
    error.code === 'CHATGPT_ACCOUNT_BUSY' && error.message.includes('未发送') && !error.message.includes('private'));
  assert.equal(sends, 0);
});

test('an invalid replay from a completed response cannot release a tool or trigger a resend', async () => {
  let sends = 0;
  const adapter = new ChatGPTPlanAdapter({
    session: { request: (_id, _model, send) => send('synthetic', new AbortController().signal, 'test') },
    assertRequest() {},
    fetcher() {
      sends++;
      return completedPlanResponse('resp_invalid', [
        { type: 'reasoning', encrypted_content: 'synthetic-private', summary: [] },
        { type: 'function_call', call_id: 'call_sample', name: 'write', arguments: '{}' },
      ]);
    },
  });
  const chunks = [];
  await assert.rejects(drain(adapter, networkOptions, c => chunks.push(c)), error =>
    error.code === 'CHATGPT_RESPONSE_INVALID' && !error.message.includes('synthetic-private'));
  assert.equal(sends, 1);
  assert.deepEqual(chunks, []);
});

test('unclassified account errors do not disclose secrets or imply a send', async () => {
  const adapter = new ChatGPTPlanAdapter({
    session: { request: async () => { throw new Error('synthetic private data'); } },
    assertRequest: assert.fail, fetcher: assert.fail,
  });
  await assert.rejects(drain(adapter, networkOptions), error =>
    error.code === 'CHATGPT_ACCOUNT_CHECK_FAILED' && error.message.includes('未发送') && !error.message.includes('private'));
});

test('main subscription requests keep an opaque per-conversation session-id across retries', async () => {
  const sent = [];
  let login = 'login-id';
  let role = 'main';
  const adapter = new ChatGPTPlanAdapter({
    session: { request: (_account, _model, send) => send('synthetic', new AbortController().signal, login) },
    assertRequest: () => role,
    fetcher(_url, { headers, body }) {
      sent.push({ id: new Headers(headers).get('session-id'), body });
      if (sent.length === 1) throw transportError(temporaryDns);
      return completedPlanResponse('resp_test', [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ready' }] },
      ], JSON.parse(body).model);
    },
  });
  const run = (sessionId, overrides = {}) => drain(adapter, { ...networkOptions, sessionId, ...overrides });
  await run('dialog-A');
  await run('dialog-A', { messages: [{ role: 'user', content: [{ type: 'text', text: 'next' }] }] });
  await run('dialog-B');
  await run('dialog-A', { provider: chatGPTPlanProvider('other') });
  await run('dialog-A', { model: 'gpt-6-astra' });
  await run(undefined);
  await run('   ');
  role = 'learning';
  await run('dialog-A');
  role = undefined;
  await run('dialog-A');
  const ids = sent.map(request => request.id);
  assert.match(ids[0], /^[a-f0-9]{64}$/);
  assert.deepEqual(ids.slice(0, 3), Array(3).fill(ids[0]));
  assert.equal(new Set(ids.slice(2, 6)).size, 4);
  assert.deepEqual(ids.slice(6), [null, null, null, null]);
  assert.equal(sent[0].body, sent[6].body);
  role = 'main';
  login = 'new-login';
  await run('dialog-A');
  assert.match(sent.at(-1).id, /^[a-f0-9]{64}$/);
  assert.notEqual(sent.at(-1).id, ids[0]);
});

test('subscription Fast is opt-in, persistent and restricted to the chosen account, model and main role', async () => {
  const tiers = [{ id: 'priority', description: '1.5x speed, increased usage' }];
  const f = fixture({ tiers }), first = f.restart();
  await first.signIn();
  const accountId = (await first.status()).selected;
  const choice = { accountId, model: networkOptions.model, speed: '1.5', fast: true };
  const send = async (session, role, model = choice.model) => {
    let body;
    const adapter = new ChatGPTPlanAdapter({ session, assertRequest: () => role, fetcher: async (_, init) => {
      body = JSON.parse(init.body);
      return completedPlanResponse('resp_test', [], model);
    } });
    await drain(adapter, { ...networkOptions, provider: chatGPTPlanProvider(accountId), model });
    return body;
  };
  const standard = await send(first, 'main');
  assert.equal('service_tier' in standard, false);
  await assert.rejects(first.setSpeed({ ...choice, accountId: 'other' }));
  await assert.rejects(first.setSpeed({ ...choice, fast: 'true' }));
  await assert.rejects(first.setSpeed({ ...choice, model: 'gpt-6.1-sol' }));
  await assert.rejects(first.setSpeed({ ...choice, speed: '3' }));
  await first.setSpeed(choice);
  const second = f.restart();
  assert.equal((await second.models(accountId))[0].fast, true);
  assert.deepEqual(await send(second, 'main'), { ...standard, service_tier: 'priority' });
  for (const role of ['learning', 'consolidation', undefined]) assert.deepEqual(await send(second, role), standard);
  assert.equal((await send(second, 'main', 'gpt-6.1-sol')).service_tier, undefined);
  await second.setSpeed({ ...choice, fast: false });
  assert.deepEqual(await send(second, 'main'), standard);
  await second.setSpeed(choice);
  tiers[0].description = '2x speed, increased usage';
  const updated = (await second.models(accountId))[0];
  assert.equal(updated.speed, '2');
  assert.equal(updated.fast, false);
  await assert.rejects(second.setSpeed(choice));
  await second.setSpeed({ ...choice, speed: '2' });
  assert.equal((await send(second, 'main')).service_tier, 'priority');
  tiers.length = 0;
  assert.equal((await second.models(accountId))[0].speed, undefined);
  assert.deepEqual(await send(second, 'main'), standard);
});

test('directory reuse is bounded by the original read, active login and permissions', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const account = { accessToken: 'fixture', sessionId: 'first', expiresAt: Date.now() + 600000,
    scopes: ['resource.invoke', 'chatgpt.tokens.use.direct'] };
  const current = { active: 'a', accounts: { a: account } };
  let calls = 0, empty = false, fail = false;
  const session = createChatGPTPlanSession({ vault: { transaction: fn => fn(current, async () => {}) },
    fetcher: async () => {
      calls++;
      if (fail) throw new Error('offline');
      return Response.json({ models: empty ? [] : [{ slug: 'gpt-6.3-astra', display_name: 'A' + calls, visibility: 'list' }] });
    } });
  const read = () => session.models('a', undefined, { directory: true });
  const original = await session.models('a');
  original[0].label = 'mutated';
  t.mock.timers.tick(59999);
  assert.equal((await read())[0].label, 'A1');
  t.mock.timers.tick(1);
  assert.equal((await read())[0].label, 'A2');
  assert.equal((await session.models('a'))[0].label, 'A3');
  current.active = 'b';
  await assert.rejects(read(), { code: 'chatgpt_account_changed' });
  current.active = 'a';
  account.sessionId = 'second';
  assert.equal((await read())[0].label, 'A4');
  await session.recordFailure('a', 'first', 'CHATGPT_MODEL_UNAVAILABLE');
  assert.equal((await read())[0].label, 'A4');
  account.blocked = 'CHATGPT_PLAN_LIMIT';
  await assert.rejects(read());
  delete account.blocked;
  await session.recordFailure('a', 'second', 'CHATGPT_MODEL_UNAVAILABLE');
  empty = true;
  assert.deepEqual(await read(), []);
  empty = false;
  assert.equal((await read())[0].label, 'A6');
  fail = true;
  await assert.rejects(session.models('a'));
  fail = false;
  assert.equal((await read())[0].label, 'A8');
  assert.equal(calls, 8);
});

test('late model listings cannot restore invalidated entries or replace a newer listing', async () => {
  const pending = Promise.withResolvers();
  const current = { active: 'a', accounts: { a: { accessToken: 'fixture', sessionId: 'one',
    expiresAt: Date.now() + 600000, scopes: ['resource.invoke', 'chatgpt.tokens.use.direct'] } } };
  const response = label => Response.json({ models: [{ slug: 'gpt-6.3-astra', display_name: label, visibility: 'list' }] });
  let calls = 0;
  const session = createChatGPTPlanSession({ vault: { transaction: fn => fn(current, async () => {}) },
    fetcher: async () => ++calls === 1 ? pending.promise : response('new') });
  const old = session.models('a');
  await nextTick();
  await session.recordFailure('a', 'one', 'CHATGPT_MODEL_UNAVAILABLE');
  await session.models('a');
  pending.resolve(response('old'));
  await assert.rejects(old);
  assert.equal((await session.models('a', undefined, { directory: true }))[0].label, 'new');
  assert.equal(calls, 2);
});

function offlineDirectory(t) {
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const account = { accessToken: 'fixture', sessionId: 'first', expiresAt: Date.now() + 3600000,
    scopes: ['resource.invoke', 'chatgpt.tokens.use.direct'] };
  const current = { active: 'a', accounts: { a: account } };
  const state = { calls: 0, status: 200, account, current };
  const session = createChatGPTPlanSession({ vault: { transaction: fn => fn(current, async () => {}) },
    fetcher: async () => {
      state.calls++;
      if (!state.status) throw new Error('offline');
      return Response.json({ models: [{ slug: 'gpt-6.3-astra', display_name: 'A' + state.calls, visibility: 'list' }] },
        { status: state.status });
    } });
  return Object.assign(state, { session, read: () => session.models('a', undefined, { directory: true }) });
}

test('directory reuse and temporary fallback share the original timestamp', async t => {
  const f = offlineDirectory(t);
  const first = await f.read();
  f.status = 0;
  t.mock.timers.tick(59999);
  assert.deepEqual(await f.read(), first);
  assert.equal(f.calls, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(await f.read(), first);
  assert.equal(f.calls, 2);
  t.mock.timers.tick(839999);
  for (const status of [408, 429, 503]) {
    f.status = status;
    assert.deepEqual(await f.read(), first);
  }
  t.mock.timers.tick(1);
  await assert.rejects(f.read());
  assert.equal(f.calls, 6);
});

for (const status of [401, 403]) test('directory denial clears the prior list ' + status, async t => {
  const f = offlineDirectory(t);
  await f.read();
  t.mock.timers.tick(60000);
  f.status = status;
  await assert.rejects(f.read());
  f.status = 0;
  await assert.rejects(f.read());
});

test('fallback cannot authorize a send, a manual refresh or a different login', async t => {
  const f = offlineDirectory(t);
  await f.read();
  t.mock.timers.tick(60000);
  f.status = 503;
  await f.read();
  let sends = 0;
  await assert.rejects(f.session.request('a', 'gpt-6.3-astra', () => { sends++; }));
  assert.equal(sends, 0);
  await assert.rejects(f.session.models('a'));
  f.status = 200;
  await f.read();
  f.status = 0;
  f.account.sessionId = 'other';
  await assert.rejects(f.read());
  f.current.active = null;
  await assert.rejects(f.read());
});

test('Sol trial requires an advertised tier, Medium and consolidation; main selection stays unchanged', async t => {
  const account = { accessToken: 'fixture', sessionId: 'first', expiresAt: Date.now() + 3600000,
    scopes: ['resource.invoke', 'chatgpt.tokens.use.direct'] };
  const model = 'gpt-6.2-sol', current = { active: 'a', accounts: { a: account } };
  const options = { ...networkOptions, provider: chatGPTPlanProvider('a'), model, reasoningEffort: 'medium', tools: [] };
  const tiers = [{ id: 'ultrafast' }];
  const session = createChatGPTPlanSession({ solConsolidation: true, vault: { transaction: fn => fn(current, async () => {}) },
    fetcher: async () => Response.json({ models: [
      { slug: networkOptions.model, display_name: 'Astra', visibility: 'list' },
      { slug: model, display_name: 'Sol', visibility: 'list', service_tiers: tiers },
    ] }) });
  t.after(() => session.close());
  let role = 'consolidation', sends = 0;
  const config = { session, assertRequest: () => role, fetcher: async (_, init) => {
    sends++;
    assert.equal(JSON.parse(init.body).service_tier, 'ultrafast');
    const text = await completedPlanResponse('trial', [], model).text();
    return new Response(text.replace('"status":"completed"', '"status":"completed","service_tier":"default"'), { headers: { "content-type": "text/event-stream" } });
  } };
  await assert.rejects(drain(new ChatGPTPlanAdapter(config), options));
  const adapter = new ChatGPTPlanAdapter({ ...config, solConsolidation: true });
  assert.deepEqual((await adapter.listModels(options.provider)).map(m => m.id), [networkOptions.model]);
  let receipt;
  await drain(adapter, options, chunk => { if (chunk.type === 'finish') receipt = chunk[Symbol.for('arcfold.chatgptPlanTier')]; });
  assert.deepEqual(receipt, { requested: 'ultrafast', reported: 'default' });
  for (role of ['main', 'attribution', 'answer_review', 'learning']) await assert.rejects(drain(adapter, options));
  role = 'consolidation';
  await assert.rejects(drain(adapter, { ...options, reasoningEffort: 'low' }));
  tiers.length = 0;
  await session.models('a');
  await assert.rejects(drain(adapter, options));
  assert.equal(sends, 1);
});

test('a confirmed write suppresses a transport retry even for a connection-shaped error', async () => {
  let sent = 0;
  const adapter = new ChatGPTPlanAdapter({
    assertRequest(_options, bind) { bind(() => sent++); return 'main'; },
    session: { request: (_account, _model, send) => send('fixture', AbortSignal.timeout(3000), 'test') },
    fetcher: async (_, init) => { init.onSent(); throw transportError(temporaryDns); },
  });
  await assert.rejects(drain(adapter, networkOptions), { code: 'CHATGPT_NETWORK_FAILED' });
  assert.equal(sent, 1);
});
