import test from 'node:test';
import assert from 'node:assert/strict';
import { learningFixture, checkpointResult } from './fixtures/tree-learning/helpers.mjs';
import { TreeRuntime } from '../src/tree/runtime.mjs';
import { InductionService } from '../src/tree/induction.mjs';
import { fail } from '../src/tree/contracts.mjs';

// A goal that cannot be planned must never stop the other goals or queued workers.
function scanner(t) {
  const f = learningFixture(t), diagnostics = [], plans = [], started = [], learning = [];
  const induction = new InductionService({ repository: f.repo, contextBuilder: f.builder, jobs: f.jobs,
    modelConfig: f.config, learning: f.checkpoints });
  const runtime = Object.assign(Object.create(TreeRuntime.prototype), {
    closed: false, repo: f.repo, consolidation: f.consolidation, workers: new Map(),
    signalReflection: { active: () => false },
    learning: { planCorrections() {}, enqueue: (id, reason) => learning.push([id, reason]), pendingTurns: id => f.checkpoints.pendingTurns(id) },
    verification: { enqueueCorrection() {} }, induction: { plan: induction.plan.bind(induction), enqueue: plan => plans.push([plan.nodeId, plan.reason]) },
    jobs: { queued: () => [], prepare() {}, transition() {} },
    diagnostic: (kind, error, extra = {}) => diagnostics.push({ kind, code: error.code, ...extra }),
    runWorker: async id => { started.push(id); }, kick() {},
  });
  const stale = nodeId => {
    const node = f.repo.get('tree_nodes', nodeId);
    f.repo.transaction(() => f.repo.save('tree_nodes', { ...node, lastOwnTurnAt: '2026-01-01T00:00:00.000Z' }, node.revision));
  };
  const learned = async (node, text) => {
    const turn = await f.turn(node, text);
    assert.equal(f.complete(f.learning.enqueue(turn.id, node), checkpointResult()).status, 'committed');
    return turn;
  };
  const revoke = nodeId => {
    runtime.induction.plan = (node, reason) => node.id === nodeId ? fail('SOURCE_CHANGED', 'One synthetic source is unavailable') : induction.plan(node, reason);
  };
  return { f, runtime, diagnostics, plans, started, stale, learned, revoke, learning };
}

test('an induction planning error is isolated from another goal leaving on the same scan', async t => {
  const { f, runtime, diagnostics, plans, learned, revoke } = scanner(t);
  const broken = f.seedGoal('原文缺失'), healthy = f.seedGoal('另一个目标'), current = f.seedGoal('当前目标');
  await learned(broken, '一'); await learned(healthy, '二'); await learned(current, '三');
  revoke(broken);
  runtime.planScan();
  assert.deepEqual(plans, [[healthy, 'node_leave']]);
  assert.deepEqual(diagnostics.map(d => [d.kind, d.code, d.nodeId, d.reason]), [['induction_plan', 'SOURCE_CHANGED', broken, 'node_leave']]);
  assert.equal(f.repo.get('tree_summaries', f.repo.get('tree_nodes', broken).currentSummaryId).reason, 'node_leave');
});

test('a completed goal that cannot be planned does not stop the other completed goal', async t => {
  const { f, runtime, diagnostics, plans, learned, revoke } = scanner(t);
  const broken = f.seedGoal('完成但原文缺失'), done = f.seedGoal('正常完成');
  await learned(broken, '做完了'); await learned(done, '也做完了');
  f.asUser();
  for (const nodeId of [broken, done])
    f.tree.setStatus(f.cmd({ nodeId, status: 'completed', sourceRefs: [] }, f.expected('tree_nodes', nodeId)));
  revoke(broken);
  runtime.planScan();
  assert.deepEqual(plans, [[done, 'node_complete']]);
  assert.deepEqual(diagnostics.map(d => [d.kind, d.code, d.nodeId, d.reason]), [['induction_plan', 'SOURCE_CHANGED', broken, 'node_complete']]);
});

test('queued jobs are started even when planning fails unexpectedly', async t => {
  const { runtime, diagnostics, started } = scanner(t);
  runtime.planScan = () => { throw Object.assign(new Error('unexpected planning failure'), { code: 'SYNTHETIC' }); };
  runtime.jobs.queued = () => [{ id: 'queued-learning', role: 'learning', input: { outputProtocol: 'checkpoint-v1' }, trigger: {} }];
  const progress = await runtime.scanOne();
  await Promise.all(runtime.workers.values());
  assert.equal(progress, true);
  assert.deepEqual(started, ['queued-learning']);
  assert.deepEqual(diagnostics.map(d => [d.kind, d.code]), [['scan_planning', 'SYNTHETIC']]);
});

test('idling still queues learning; induction requires departure, completion or the measured budget', async t => {
  const { f, runtime, plans, stale, learned, learning } = scanner(t), goal = f.seedGoal('合成当前目标');
  const turn = await f.turn(goal, '未学习的原话。');
  stale(goal);
  runtime.planScan();
  assert.deepEqual(learning, [[goal, 'leave_timeout']]);
  assert.deepEqual(plans, []);
  assert.equal(f.complete(f.learning.enqueue(turn.id, goal), checkpointResult()).status, 'committed');
  runtime.planScan();
  assert.deepEqual(plans, []);
  await learned(f.seedGoal('现在切换到这里'), '切换。');
  runtime.planScan();
  assert.deepEqual(plans, [[goal, 'node_leave']]);
});

test('reflection on the learned path is processed before induction may be planned', async t => {
  const { f, runtime, plans, learned } = scanner(t);
  const old = f.seedGoal('合成旧目标'), current = f.seedGoal('合成当前目标');
  await learned(old, '第一件事。');
  await learned(current, '第二件事。');
  runtime.signalReflection.active = id => id === old;
  runtime.planScan();
  assert.deepEqual(plans, []);
  runtime.signalReflection.active = () => false;
  runtime.planScan();
  assert.deepEqual(plans, [[old, 'node_leave']]);
});
