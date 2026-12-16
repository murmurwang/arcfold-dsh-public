import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import { ChatGPTPlanAdapter } from '../src/desktop/chatgpt-plan-adapter.mjs';
import { installChatGPTPlan, mountChatGPTPlan } from '../src/desktop/chatgpt-plan-host.mjs';

test('older AnswerReview still uses the normal job guard for subscription dispatch', async () => {
  let adapter;
  let projected = 0;
  let requests = 0;
  let allowed = true;
  const job = { role: 'main' };
  const runtime = {
    nativeModels: true,
    answerReview: {},
    owner: { assertRequest() { projected++; return { metadata: { treeJobId: 'test' } }; } },
    jobs: { get: () => job },
    backgroundCanRun(current) { assert.equal(current, job); return allowed; },
    kick() {},
  };
  const session = {
    async status() { return { selected: 'test', accounts: [{ id: 'test' }], learning: null }; },
    async request(_account, _model, dispatch) { return dispatch('synthetic-token', new AbortController().signal, 'test'); },
    async recordFailure() {},
  };
  const ctx = {
    root: { get: key => key === 'arcfoldTreeRuntime' ? runtime : undefined, emit() {} },
    inject(_services, install) {
      install({ llm: { registerAdapter(_providers, value) { adapter = value; } }, effect() {} });
    },
    effect() {},
    provide() {},
  };
  const service = mountChatGPTPlan(ctx, { session, async fetcher() {
    requests++;
    return Response.json({ error: { code: 'synthetic_rejection' } }, { status: 400 });
  } });
  await service.status();
  const options = { provider: 'chatgpt-plan-test', model: 'gpt-6.3-astra', messages: [{ role: 'user', content: [{ type: 'text', text: 'synthetic' }] }] };
  const stream = async () => { for await (const _ of adapter.stream(options)) { /* drain */ } };
  await assert.rejects(stream, error => error.message.includes('400'));
  assert.equal(projected, 1);
  assert.equal(requests, 1);
  allowed = false;
  await assert.rejects(stream, { code: 'CHATGPT_LOCAL_REQUEST_REJECTED' });
  assert.equal(projected, 2);
  assert.equal(requests, 1);
});

test('main, learning and consolidation get the longer total deadline', async t => {
  let role = 'main';
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', ms => {
    deadlines.push(ms);
    const controller = new AbortController();
    queueMicrotask(() => controller.abort(new DOMException('test timeout', 'TimeoutError')));
    return controller.signal;
  });
  let adapter;
  const job = {};
  const runtime = {
    nativeModels: true,
    owner: { assertRequest() { return { metadata: { treeJobId: 'test' } }; } },
    jobs: { get() { return { ...job, role }; } },
    backgroundCanRun: () => true,
    kick() {},
  };
  const session = {
    async status() { return { selected: 'test', accounts: [{ id: 'test' }], learning: null }; },
    async request(_account, _model, dispatch) { return dispatch('synthetic-token', new AbortController().signal, 'test'); },
  };
  const ctx = {
    root: { get: key => key === 'arcfoldTreeRuntime' ? runtime : undefined, emit() {} },
    inject(_services, install) {
      install({ llm: { registerAdapter(_providers, value) { adapter = value; } }, effect() {} });
    },
    effect() {},
    provide() {},
  };
  const service = mountChatGPTPlan(ctx, { session, async fetcher(_url, { signal }) {
    await Promise.resolve();
    signal.throwIfAborted();
    assert.fail('timed-out test request reached the provider');
  } });
  await service.status();
  const stream = () => adapter.stream({ provider: 'chatgpt-plan-test', model: 'gpt-6.3-astra',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'synthetic' }] }],
  }).next();
  for (const selectedRole of ['main', 'learning', 'consolidation', 'verification']) {
    role = selectedRole;
    await assert.rejects(stream, { code: 'CHATGPT_RESPONSE_TIMEOUT' });
  }
  assert.deepEqual(deadlines, [300_000, 300_000, 300_000, 120_000]);
});

test('desktop proxy configuration is local, optional and never logged verbatim',
  { skip: process.platform !== 'darwin' }, async t => {
    const home = await mkdtemp(join(tmpdir(), 'plan-proxy-'));
    t.after(() => rm(home, { recursive: true, force: true }));
    const config = join(home, 'arcfold-chatgpt-plan', 'local-http-proxy');
    await mkdir(join(home, 'arcfold-chatgpt-plan'));
    const inspect = () => {
      const effects = [];
      const warnings = [];
      const ctx = {
        root: {},
        logger: { warn(message) { warnings.push(message); } },
        effect(cleanup, label) { effects.push({ cleanup, label }); },
        inject() {},
        provide() {},
      };
      assert.ok(installChatGPTPlan(ctx, home));
      return { effects, warnings };
    };
    assert.equal(inspect().effects.length, 1);
    await writeFile(config, 'http://127.0.0.1:9999/\n');
    const configured = inspect();
    assert.deepEqual(configured.warnings, []);
    const route = configured.effects.find(({ label }) => label === 'Close the ChatGPT subscription connection');
    assert.ok(route);
    await route.cleanup()();
    for (const invalid of ['http://192.0.2.1:9999/', 'http://synthetic-local-secret@127.0.0.1:9999/', 'bad URL']) {
      await writeFile(config, invalid);
      const failed = inspect();
      assert.equal(failed.effects.length, 1);
      assert.equal(failed.warnings.length, 1);
      assert.equal(failed.warnings[0].includes(invalid), false);
    }
  });

test('the local proxy path retries TCP connection refusal once and never falls back to direct', async t => {
  const proxy = createServer();
  let tunnels = 0;
  proxy.on('connect', (_request, socket) => {
    tunnels++;
    socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
  });
  async function listen(port) {
    proxy.listen(port, '127.0.0.1');
    await once(proxy, 'listening');
  }
  await listen(0);
  const { port } = proxy.address();
  const closed = once(proxy, 'close');
  proxy.close();
  await closed;
  const dispatcher = new ProxyAgent({ uri: 'http://127.0.0.1:' + port });
  t.after(async () => {
    await dispatcher.destroy();
    if (proxy.listening) await new Promise(resolve => proxy.close(resolve));
  });
  let attempts = 0;
  const adapter = new ChatGPTPlanAdapter({
    session: { request: (_account, _model, send) => send('synthetic', new AbortController().signal) },
    assertRequest() {},
    async fetcher(url, init) {
      attempts++;
      try { return await undiciFetch(url, { ...init, dispatcher }); }
      catch (error) {
        if (attempts === 1) {
          assert.equal(error.cause?.code, 'ECONNREFUSED');
          assert.equal(error.cause?.syscall, 'connect');
          await listen(port);
        }
        throw error;
      }
    },
  });
  await assert.rejects(async () => {
    for await (const _ of adapter.stream({ provider: 'chatgpt-plan-test', model: 'gpt-6.3-astra',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'synthetic' }] }] })) { /* drain */ }
  }, { code: 'CHATGPT_NETWORK_FAILED', message: /结果未确认/ });
  assert.equal(attempts, 2);
  assert.equal(tunnels, 1);
});

test('only provider directory reads opt into reusing the subscription listing', async () => {
  let adapter;
  const calls = [];
  const session = {
    async status() { return { selected: 'test', accounts: [{ id: 'test', planAuthorized: true }] }; },
    async models(...args) { calls.push(args); return [{ id: 'gpt-6.3-astra', label: 'Synthetic' }]; },
  };
  const service = mountChatGPTPlan({
    root: { get() {}, emit() {} }, effect() {}, provide() {},
    inject(_, install) {
      install({ llm: { registerAdapter(_providers, value) { adapter = value; } }, effect() {} });
    },
  }, { session });
  await service.status();
  assert.equal((await adapter.listModels('chatgpt-plan-test')).length, 1);
  await service.models();
  assert.deepEqual(calls, [['test', undefined, { directory: true }], ['test']]);
});
