import assert from 'node:assert/strict';
import test from 'node:test';
import { bootstrapFixture } from './fixtures/tree-integration/bootstrap.mjs';
import { checkpointResult, emptyVerification } from './fixtures/tree-learning/helpers.mjs';
import { ClaudePlanAdapter, claudeProvider, conversation } from '../src/desktop/claude-plan.mjs';
import { switchPolicy, trialHome } from '../src/desktop/claude-switch.mjs';
import { mountChatGPTPlan } from '../src/desktop/chatgpt-plan-host.mjs';
import { createChatGPTPlanSession } from '../src/desktop/chatgpt-plan-session.mjs';

const codex = { provider: 'chatgpt-plan-test', model: 'gpt-6.3-astra', reasoningEffort: 'medium' };
const claude = { provider: claudeProvider, model: 'sonnet' };
const login = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'pro' };
const success = result => ({ type: 'result', subtype: 'success', is_error: false, result,
  usage: { input_tokens: 100, output_tokens: 12 } });
function response(text) {
  const id = 'resp_fixture', model = codex.model;
  const events = [{ type: 'response.created', response: { id, model } },
    { type: 'response.completed', response: { id, model, status: 'completed', error: null,
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
      usage: { input_tokens: 6, input_tokens_details: { cached_tokens: 0 },
        output_tokens: 2, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 8 } } }];
  return new Response(events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join(''), { headers: { 'Content-Type': 'text/event-stream' } });
}
function mockVault() {
  const data = { active: 'test', accounts: { test: { accessToken: 'fixture', sessionId: 'synthetic', expiresAt: Date.now()+3600000,
    scopes: ['resource.invoke','chatgpt.tokens.use.direct'] } } };
  const session = createChatGPTPlanSession({ vault: { transaction: fn => fn(data, async () => {}) },
    fetcher: async () => Response.json({ models: ['gpt-6-astra',codex.model].map(slug => ({ slug, display_name: slug, visibility: 'list' })) }) });
  return { data, session };
}
function reply(messages, text) {
  for (const message of messages) {
    try {
      const input = JSON.parse(message);
      if (input.role === 'attribution') return JSON.stringify({ actions: [{ action: 'continue', nodeId: input.scope.nodeIds[0] }], statusChanges: [] });
      if (input.role === 'learning') return JSON.stringify(checkpointResult());
      if (input.role === 'verification') return JSON.stringify(emptyVerification());
    } catch {}
  }
  return text;
}
test('resume old Codex conversation, decline then consent, preserve history, learn on Codex, return to Codex', async t => {
  const { data, session } = mockVault();
  const calls = [], prompts = [];
  let allow = false, root;
  const id = 'old-subscription';
  async function open(previous) {
    const f = await bootstrapFixture(previous, () => { throw Error('Unexpected route'); }, { nativeModels: true, fixtureRoot: root });
    root = f.root;
    const policy = switchPolicy({ defaults: () => codex, confirm: message => { prompts.push(message); return allow; } });
    let service;
    await f.ctx.plugin({ name: 'test-plan', apply(ctx) {
      service = mountChatGPTPlan(ctx, { session, claude: policy,
        runClaude: async (args, input, signal, sent) => {
          if (!input) return login;
          sent();
          const body = JSON.parse(input);
          calls.push(['claude', input]);
          const value = reply(body.messages.flatMap(m => m.content.map(b => b.text)), 'new-claude-answer');
          return success(body.tools.length ? JSON.stringify({ text: value }) : value);
        },
        fetcher: async (_url, { body }) => {
          calls.push(['codex', body]);
          return response(reply(JSON.parse(body).input.map(m => m.content), 'original-answer'));
        } });
    } });
    await new Promise(resolve => setImmediate(resolve)); await service.status();
    return f;
  }
  await t.test('seed', async part => {
    const f = await open(part);
    const agent = await f.main(id);
    agent.model.select(codex);
    assert.equal((await f.turn(agent, '旧记录：松树 917')).status, 'settled');
    assert.ok(calls.some(([route]) => route === 'codex'));
  });
  const f = await open(t);
  const agent = await f.main(id, undefined, true);
  assert.equal(agent.model.current().provider, codex.provider);
  calls.length = 0;
  assert.throws(() => agent.model.select(claude), /保留原模型/);
  assert.equal(agent.model.current().provider, codex.provider);
  assert.equal(calls.length, 0);
  allow = true;
  agent.model.select(claude);
  const turn = await f.turn(agent, '请继续原记录');
  assert.equal(turn.status, 'settled');
  assert.ok(calls.some(([route,body]) => route === 'claude' && body.includes('original-answer') && body.includes('松树 917')));
  assert.equal(data.claudeLearning?.model, codex.model);
  assert.equal(data.learning, undefined);
  const status = await f.ctx.get('arcfoldChatGPTPlan').status({ sessionId: id });
  assert.equal(status.backgroundPaused, false);
  assert.equal(status.learning?.provider, codex.provider);
  assert.ok(calls.filter(([route]) => route === 'claude').every(([, body]) => !body.includes('replayState')));
  assert.ok(f.runtime.learning.requestCompaction(turn.nodeIds[0]));
  await f.runtime.idle();
  assert.ok(calls.some(([route,body]) => route === 'codex' && body.includes('learning')));
  data.accounts.test.blocked = 'CHATGPT_PLAN_LIMIT';
  calls.length = 0;
  assert.equal((await f.turn(agent, '只用主对话')).status, 'settled');
  assert.ok(calls.length && calls.every(([route]) => route === 'claude'));
  delete data.accounts.test.blocked;
  await f.ctx.get('arcfoldChatGPTPlan').status();
  agent.model.select(codex);
  assert.equal((await f.turn(agent, '切回继续')).status, 'settled');
  assert.ok(calls.some(([route,body]) => route === 'codex' && body.includes('new-claude-answer')));
  assert.ok(prompts.some(text => text.includes('OpenAI')));
});

test('only test profiles opt in', () => {
  assert.equal(trialHome('/fixture/.arcfold-test/home','/fixture'), true);
  assert.equal(trialHome('/fixture/.arcfold-test2/home','/fixture'), true);
  assert.equal(trialHome('/fixture/.dsh','/fixture'), false);
  assert.equal(trialHome('/other/.arcfold-test2/home','/fixture'), false);
});
const input = () => ({ ...claude, signal: new AbortController().signal,
  system: 'test system', messages: [{ role: 'user', content: [{ type: 'text', text: 'private test' }] }],
  tools: [{ name: 'read', description: 'Read an approved file', parameters: { type: 'object' } }] });
test('no Claude-native execution, no secret replay, host tools and original roles preserved', async () => {
  const options = input();
  options.messages.unshift({ role: 'assistant', source: { provider: codex.provider, replayState: { response: 'opaque-secret' } },
    content: [{ type: 'reasoning', text: 'internal' }, { type: 'text', text: 'visible' }] });
  assert.throws(() => conversation(options, 'another-account'), /不一致/);
  let sentCount = 0;
  const adapter = new ClaudePlanAdapter(() => ({ account: codex.provider, sent: () => sentCount++ }),
    async (args, text, signal, sent) => {
      if (!text) return login;
      assert.equal(args[args.indexOf('--tools') + 1], '');
      assert.equal(args[args.indexOf('--max-turns') + 1], '1');
      assert.ok(args.includes('--strict-mcp-config') && args.includes('--no-session-persistence'));
      assert.doesNotMatch(args.join(' '), /private test/);
      assert.doesNotMatch(text, /opaque-secret|internal/);
      assert.match(text, /visible/);
      assert.deepEqual(JSON.parse(text).tools, options.tools);
      sent();
      return success('{"tool":"read","input":{"path":"fixture"}}');
    });
  const chunks = await Array.fromAsync(adapter.stream(options));
  assert.equal(sentCount, 1);
  assert.equal(chunks[1].block.name, 'read');
  assert.equal(chunks.at(-1).reason.kind, 'tool-calls');
});
test('unavailable login, paid key, cancellation, malformed result and unlisted tools fail closed', async () => {
  for (const status of [{}, { ...login, apiKeySource: 'env' }, { ...login, apiProvider: 'thirdParty' }]) {
    const adapter = new ClaudePlanAdapter(() => ({}), async (_args, data) => { assert.equal(data, undefined); return status; });
    await assert.rejects(Array.fromAsync(adapter.stream(input())), /未就绪/);
  }
  for (const raw of [success('bad'),success('{"tool":"shell","input":{}}'),{...success('ok'),is_error:true}]) {
    let calls = 0;
    const adapter = new ClaudePlanAdapter(() => ({}), async (_args, data) => { if (!data) return login; calls++; return raw; });
    await assert.rejects(Array.fromAsync(adapter.stream(input())), /格式异常/);
    assert.equal(calls, 1);
  }
  const options = { ...input(), signal: AbortSignal.abort() };
  await assert.rejects(Array.fromAsync(new ClaudePlanAdapter(() => assert.fail()).stream(options)), { name: 'AbortError' });
});
test('no implicit Claude learning; pause, account change and exhaustion stop Codex dispatch', async () => {
  const { session, data } = mockVault();
  const agent = { session: {}, model: { current: () => claude } };
  const policy = switchPolicy({ defaults: () => codex, confirm: () => false });
  const service = mountChatGPTPlan({ root: { get: () => undefined }, inject() {}, effect() {}, provide() {} }, { session, claude: policy });
  const signal = new AbortController().signal;
  for (const mode of [undefined, 'conversation', 'paused', 'api']) {
    data.learning = mode ? { mode } : null;
    await service.beforeTurn(agent, claude, signal);
    assert.equal(data.claudeLearning, undefined);
    assert.throws(() => service.backgroundSelection(claude,'learning'), /暂停/);
    assert.equal(service.canRunBackground(claude,claude,'learning'), false);
  }
  data.learning = { mode: 'plan', accountId: 'test', ...codex };
  await service.status();
  assert.equal(service.canRunBackground(codex,claude,'learning'), true);
  data.active = 'other';
  await service.status();
  assert.equal(service.canRunBackground(codex,claude,'learning'), false);
  data.active = 'test';
  data.accounts.test.blocked = 'CHATGPT_PLAN_LIMIT';
  await service.status();
  assert.equal(service.canRunBackground(codex,claude,'learning'), false);
});

test('account drift before confirmation cannot overwrite a paused preference or select the first model', async () => {
  const { session, data } = mockVault();
  const signal = new AbortController().signal;
  const selection = { mode: 'plan', accountId: 'test', ...codex };
  data.active = 'someone-else';
  await assert.rejects(session.saveClaudeLearning(selection,signal));
  data.active = 'test';
  data.learning = { mode: 'paused' };
  await assert.rejects(session.saveClaudeLearning(selection,signal));
  assert.equal(data.claudeLearning, undefined);
  data.learning = { mode: 'conversation' };
  const policy = switchPolicy({ defaults: () => undefined, confirm: () => true });
  const service = mountChatGPTPlan({ root: { get: () => undefined }, inject() {}, effect() {}, provide() {} }, { session, claude: policy });
  await service.beforeTurn({ session: {} }, claude, signal);
  assert.equal(data.claudeLearning, undefined);
  assert.equal(service.canRunBackground(codex,claude,'learning'),false);
  await session.saveClaudeLearning(selection,signal);
  await session.saveLearning({ mode: 'paused' },signal);
  assert.equal(data.claudeLearning, undefined);
});

test('keep user words distinct from application context and fixed auxiliary tasks', () => {
  const contents = ['user','arcfold/tree-context','runtime-context','arcfold/tree-job'].map(kind =>
    ({ role: 'user', source: { kind, metadata: 'must-not-leak' }, content: [{ type: 'text', text: kind }] }));
  const body = conversation({ ...input(), messages: contents });
  assert.deepEqual(JSON.parse(body).messages.map(m => m.origin), ['human','arcfold-context','arcfold-context','task']);
  assert.doesNotMatch(body, /must-not-leak/);
});
