import test from 'node:test';
import assert from 'node:assert/strict';
import { learningFixture, checkpointResult } from './fixtures/tree-learning/helpers.mjs';
import { TreeRuntime } from '../src/tree/runtime.mjs';

test('recovery keeps an old regular consolidation as history without rewriting its learned summary', async t => {
  const f = learningFixture(t), node = f.seedGoal('合成旧整理');
  const turn = await f.turn(node, '请沿用这段合成材料。');
  const learning = f.learning.enqueue(turn.id, node);
  assert.equal(f.complete(learning, checkpointResult()).status, 'committed');
  const original = f.repo.get('tree_nodes', node).currentSummaryId;
  const job = f.jobs.enqueue({ role: 'consolidation', key: 'legacy-regular-summary', nodeIds: [node],
    input: { scope: { nodeIds: [node], ancestorPaths: [[f.repo.rootId(), node]], treeRevision: f.repo.meta().treeRevision },
      sources: [], knownItems: [], allowedIds: { nodeIds: [node, f.repo.rootId()] }, changeReceipts: [] },
    revisionSet: {}, config: f.config(), trigger: { kind: 'leave_timeout' } });
  f.jobs.prepare(job.id);
  const runtime = new TreeRuntime({ repository: f.repo, host: { sessions: { get: () => undefined },
    sessionPersistence: { open: async id => ({ read: async () => ({ events: f.logs.get(id) ?? [] }), close: async () => {} }) } },
    createUserMessage: value => value, defineTool: value => value, jobs: f.jobs, modelConfig: f.config,
    owner: { recover: async filter => { assert.equal(filter(f.jobs.get(job.id)), false); return []; }, close: async () => {} } });
  runtime.scanPending = true;
  await runtime.recover();
  const retired = f.jobs.get(job.id);
  assert.equal(retired.status, 'stale');
  assert.equal(retired.error.code, 'CONSOLIDATION_PROTOCOL_RETIRED');
  assert.equal(retired.inputHash, job.inputHash);
  assert.equal(f.repo.get('tree_nodes', node).currentSummaryId, original);
  await runtime.close();
});
