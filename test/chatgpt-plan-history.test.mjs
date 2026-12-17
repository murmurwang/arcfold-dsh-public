import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { historyPreferences, mountChatGPTPlan } from '../src/desktop/chatgpt-plan-host.mjs';

test('history preferences are independent, explicit and local to one desktop', t => {
  const home = mkdtempSync(join(tmpdir(), 'history-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'arcfold-chatgpt-plan');
  mkdirSync(dir);
  const off = { fast: false, idle: false };
  assert.deepEqual(historyPreferences(home), off);
  for (const [raw, expected] of [['{', off], ['null', off], ['{"fast":"true","idle":1}', off],
    ['{"fast":true}', { ...off, fast: true }], ['{"idle":true}', { ...off, idle: true }]]) {
    writeFileSync(join(dir, 'history.json'), raw);
    assert.deepEqual(historyPreferences(home), expected);
    assert.deepEqual(historyPreferences(dir), off);
  }
});
const model = 'gpt-6.3-astra';
function response(tier, incomplete) {
  const identity = { id: 'resp_synthetic', model };
  const events = [
    { type: 'response.created', response: { ...identity, service_tier: 'priority' } },
    { type: incomplete ? 'response.incomplete' : 'response.completed', response: {
      ...identity, status: incomplete ? 'incomplete' : 'completed', service_tier: tier, output: [],
      usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6,
        input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
    } },
  ];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}

test('only authorized native compression can opt into fast without changing other jobs', async () => {
  const job = { role: 'consolidation', trigger: { nativeCompaction: true }, input: { nativeCompaction: { sessionId: 's' } } };
  let adapter, accountFast = true, allowed = true;
  const tiers = [];
  const runtime = { nativeModels: true, kick() {}, jobs: { get: () => job }, backgroundCanRun: () => allowed,
    owner: { assertRequest: () => ({ metadata: { treeJobId: 'job' } }) } };
  const ctx = { root: { get: key => key === 'arcfoldTreeRuntime' ? runtime : undefined, emit() {} }, effect() {}, provide() {},
    inject(_, install) { install({ effect() {}, llm: { registerAdapter(_ids, value) { adapter = value; } } }); } };
  const history = { idle: true };
  const service = mountChatGPTPlan(ctx, { history, session: {
    async recordFailure() {},
    async status() { return { selected: 'test', accounts: [{ id: 'test' }] }; },
    request(_id, _model, dispatch) { return dispatch('synthetic', new AbortController().signal, 'test', accountFast); },
  }, async fetcher(_, init) { tiers.push(JSON.parse(init.body).service_tier); return response('default'); } });
  await service.status();
  assert.equal(service.idleHistory, true);
  async function send() {
    for await (const chunk of adapter.stream({ provider: 'chatgpt-plan-test', model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'synthetic' }] }] })) {
      if (chunk.type === 'finish') assert.equal(chunk[Symbol.for('arcfold.chatgptPlanTier')].reported, 'default');
    }
  }
  await send();
  history.fast = true;
  await send();
  accountFast = false;
  await send();
  accountFast = true;
  job.trigger.nativeCompaction = false;
  await send();
  job.role = 'learning';
  await send();
  job.role = 'main';
  await send();
  allowed = false;
  await assert.rejects(send, { code: 'CHATGPT_LOCAL_REQUEST_REJECTED' });
  assert.deepEqual(tiers, [undefined, 'priority', undefined, undefined, undefined, 'priority']);
});
