import test from 'node:test';
import assert from 'node:assert/strict';
import { integratedFixture } from './fixtures/tree-integration/native.mjs';
import { checkpointResult } from './fixtures/tree-learning/helpers.mjs';
import { digest } from '../src/tree/contracts.mjs';

const long = { name: '五步追踪表', description: '复盘合成案例时用', whenToUse: '复盘案例',
  steps: '此前对齐了什么 → 系统留下了什么 → 当时实际拿到了什么 → 有没有影响选择 → 后来发生了什么',
  pitfalls: '不补写未发生的效果', verify: '各步回查原件' };

test('checkpoint learning can link a complete long method, and both read aliases keep their result shapes', async t => {
  let mode = 'setup', methodId;
  const f = await integratedFixture(t, ({ role, input }) => {
    if (role === 'attribution') return { actions: [{ action: 'continue', nodeId: input.scope.nodeIds[0] }], statusChanges: [] };
    if (role === 'learning') {
      const [first, second] = input.turns;
      const procedure = first.sources.find(source => source.role === 'assistant' && source.text.includes(long.steps));
      const user = second.sources.find(source => source.role === 'user');
      assert.ok(procedure);
      return checkpointResult({ understandings: [{ content: '复盘要回查原件', nodeId: input.scope.nodeId, source: 'user_expressed', sourceIds: [user.id] }],
        methods: [{ serves: 'u0', extra: { kind: 'steps', text: '按表逐项解释' }, short: null, long, nodeId: input.scope.nodeId, sourceIds: [procedure.id, user.id] }] });
    }
    if (role === 'main') {
      if (mode === 'setup') return long.steps;
      if (mode === 'legacy') {
        mode = 'current';
        return { tool: { id: 'method-alias', name: 'arcfold_read_method', args: { methodId, expectedVersion: 1 } } };
      }
      if (mode === 'current') {
        mode = 'done';
        return { tool: { id: 'read-item', name: 'arcfold_read_item', args: { itemId: methodId, expectedVersion: 1 } } };
      }
    }
    return '合成回复。';
  }, { requestTimeoutMs: 12000 });
  const agent = await f.main('checkpoint-long-method'), root = f.repo.rootId();
  await f.turn(agent, '给我合成复盘模板。');
  await f.turn(agent, '以后沿用这个模板。');
  const job = f.runtime.learning.enqueue(root, 'compaction');
  const learned = await f.owner.run(job.id); assert.equal(learned.status, 'committed', JSON.stringify(learned.error));
  [methodId] = learned.resultRef.methods.itemIds;
  const outcome = f.repo.get('tree_methods', digest(['method', methodId, 1]));
  assert.deepEqual(outcome.long, long);
  assert.equal(outcome.servesItemId, learned.resultRef.understandings.itemIds[0]);
  mode = 'legacy'; await f.turn(agent, '按模板复盘。');
  const replies = new Map(agent.session.snapshotEvents().filter(e => e.type === 'tool/result').map(e => [e.data.message.toolCallId, e.data.message]));
  assert.equal(replies.get('method-alias').isError, false);
  assert.deepEqual(JSON.parse(replies.get('method-alias').content[0].text),
    { ok: true, value: { methodId, version: 1, long, scopeNodeId: root, scripts: [] } });
  assert.deepEqual(JSON.parse(replies.get('read-item').content[0].text).value.content.long, long);
  assert.ok(f.repo.list('tree_exposures', e => e.itemReadVersions?.some(v => v.itemId === methodId && v.version === 1)).length);
});
