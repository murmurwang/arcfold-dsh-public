import test from 'node:test';
import assert from 'node:assert/strict';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { bootstrapFixture } from './fixtures/tree-integration/bootstrap.mjs';
import { emptyLearning } from './fixtures/tree-learning/helpers.mjs';
import { assertOwnedCompaction, ownedCompactionClass } from '../src/tree/host-context.mjs';

test('native main can continue after compaction within a long tool turn', async t => {
  let steps = 0, compacted;
  const f = await bootstrapFixture(t, row => {
    if (row.role === 'attribution') return { actions: [{ action: 'continue', nodeId: row.input.scope.nodeIds[0] }], statusChanges: [] };
    if (row.role !== 'main') return emptyLearning();
    return ++steps <= 2 ? { tool: { id: 'sample-' + steps, name: 'sample', args: {} } } : '完成';
  }, { nativeModels: true, nativeHost: true });
  f.runtime.summarizeNative = async () =>
    ({ summary: [{ type: 'text', text: '合成摘要' }], provider: 'fixture', model: 'template' });
  const agent = await f.main('long-tool-turn', async ctx => {
    ctx.tools.register(defineTool({ name: 'sample', description: 'Sample', parameters: {},
      output: { schema: { type: 'json' }, render: () => [{ type: 'text', text: '样例'.repeat(4000) }] },
      execute: async () => ({ ok: true }) }));
    ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
      if (step >= 2) {
        const nodes = agent.session.surface.nodes;
        const start = nodes.find(n => agent.session.eventAt(n).data.source?.kind === 'user');
        compacted = await f.ctx.compaction.compactRegion(start, nodes.at(-1), agent, signal);
      }
      return next();
    });
  });
  const original = '本轮唯一合成指令';
  await f.turn(agent, original);
  const reason = agent.session.snapshotEvents().findLast(e => e.type === 'turn/end').data.reason;
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  assert.ok(compacted);
  assertOwnedCompaction(agent.session);
  assert.equal(steps, 3);
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'compaction/summary').length, 2);
  const body = JSON.stringify(f.requests.filter(r => r.role === 'main').at(-1).body.messages);
  assert.equal(body.split(original).length, 2);
  assert.ok(body.includes('合成摘要'));
});

test('protect all current originals, prefer the larger region and leave historical ranges alone', async () => {
  class Base {
    compactRegion(start, end) { return [start, end]; }
  }
  const Engine = ownedCompactionClass(Base, { appendPluginRecord() {}, summarize() {} });
  const engine = new Engine();
  const nodes = [1, 4, 5, 6, 7];
  const events = nodes.map(seq => ({ seq, type: 'user/message', data: { source: { kind: seq === 7 ? 'runtime-context' : 'user' } } }));
  const timeline = [{ type: 'turn/start', seq: 3 }];
  const agent = { session: { surface: { nodes }, snapshotEvents: () => timeline, eventAt: n => events.find(e => e.seq === n) } };
  const prices = nodes.map(seq => ({ seq, tokens: seq }));
  engine.ctx = { tokenMeter: { measure: () => ({ nodes: prices }) } };
  assert.deepEqual(await engine.compactRegion(1, 7, agent), [7, 7]);
  prices[0].tokens = 100;
  assert.deepEqual(await engine.compactRegion(1, 7, agent), [1, 1]);
  assert.deepEqual(await engine.compactRegion(1, 1, agent), [1, 1]);
  await assert.rejects(engine.compactRegion(4, 6, agent), { code: 'TREE_CONTEXT_UNSAFE' });
  timeline.push({ type: 'turn/end', seq: 8 });
  assert.deepEqual(await engine.compactRegion(1, 7, agent), [1, 7]);
});
