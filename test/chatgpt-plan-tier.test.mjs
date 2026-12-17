import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatGPTPlanAdapter, chatGPTPlanProvider } from '../src/desktop/chatgpt-plan-adapter.mjs';
import { NativeModelRecords } from '../src/tree/native-model-records.mjs';
import { TreeRepository } from '../src/tree/repository.mjs';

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

test('subscription receipts persist only the actual send choice and validated terminal tier', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tier-receipts-'));
  const open = () => new TreeRepository({ treeFilename: join(root, 'tree.sqlite'), userId: 'synthetic' });
  let repo = open();
  t.after(() => { repo.close(); rmSync(root, { recursive: true, force: true }); });
  const owner = { assertRequest: options => ({ requestId: options.sessionId }) };
  const records = new NativeModelRecords(repo, owner);
  const cases = [
    ['fast', true, 'priority', 'priority', 'priority'],
    ['fallback', true, 'default', 'priority', 'default'],
    ['standard', false, 'default', 'standard', 'default'],
    ['missing', true, undefined, 'priority', null],
    ['unknown', true, 'private-data', 'priority', null],
    ['malformed', true, { unexpected: 'private-data' }, 'priority', null],
    ['learning', true, 'standard', 'standard', 'standard'],
    ['retry', true, 'fast', 'priority', 'fast'],
    ['interrupted', true, 'priority', 'priority', null],
  ];
  for (const [id, fast, reported, requested] of cases) {
    const role = id === 'learning' ? 'learning' : 'main';
    repo.transaction(() => repo.save('tree_invocations', { id, jobId: id, role, nativeSessionId: id,
      ordinal: 1, modelConfigHash: 'm', promptHash: 'p', inputHash: 'i', allowedTools: [],
      state: 'admitted', ledgerRequestId: id }));
    const options = { sessionId: id, provider: chatGPTPlanProvider('demo'), model,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] };
    const sent = [];
    const adapter = new ChatGPTPlanAdapter({ assertRequest: () => role,
      session: { request: (_id, _model, send) => send('synthetic', new AbortController().signal, 'demo',
        id === 'retry' && !sent.length ? false : fast) },
      async fetcher(_, init) {
        sent.push(JSON.parse(init.body).service_tier ?? 'standard');
        if (id === 'retry' && sent.length === 1)
          throw new TypeError('dns', { cause: { code: 'EAI_AGAIN', syscall: 'getaddrinfo' } });
        return response(reported, id === 'interrupted');
      } });
    const run = async () => {
      for await (const chunk of records.stream(options, () => adapter.stream(options))) {
        if (chunk.type === 'finish') {
          assert.deepEqual(Object.getOwnPropertySymbols(chunk), []);
          assert.doesNotMatch(JSON.stringify(chunk), /service_tier|private-data/);
        }
      }
    };
    if (id === 'interrupted') await assert.rejects(run, { code: 'CHATGPT_STREAM_INTERRUPTED' });
    else await run();
    assert.deepEqual(sent, id === 'retry' ? ['standard', requested] : [requested]);
  }
  repo.close(); repo = open();
  const restored = new NativeModelRecords(repo, owner);
  for (const [id, , , requested, reported] of cases) {
    const receipt = restored.get(id);
    assert.deepEqual(receipt.serviceTier, id === 'interrupted' ? null : { requested, reported }, id);
    assert.doesNotMatch(JSON.stringify(receipt), /private-data/);
  }
});
