import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { TreeRuntime } from '../src/tree/runtime.mjs';
import { ReadScope } from '../src/tree/read-scope.mjs';

function fixture(count) {
  const nodes = Array.from({ length: count }, (_, id) => ({ id, lastOwnTurnAt: 'now', learnedThroughTurnId: 'turn' }));
  const planned = [], errors = [], departed = new Set();
  let version = 0, rounds = 0, releases = 0, dispatches = 0;
  const repo = {
    readVersion: () => version,
    get: (_, id) => nodes[id],
    list: (kind, match) => kind === 'tree_nodes' ? nodes.filter(match) : [],
  };
  const runtime = Object.assign(Object.create(TreeRuntime.prototype), {
    repo, readScope: new ReadScope(repo), shutdown: new AbortController(), scanTimingRecorded: true,
    admissions: { acquire: async () => () => { releases++; } },
    workers: new Map(), settlements: new Map(), mainAdmissions: new Map(), owner: { async close() {} },
    learning: { planCorrections() { rounds++; }, pendingTurns: () => [] },
    consolidation: { departedGoals: () => departed, dueGoals: () => [] },
    signalReflection: { active: () => false },
    induction: { plan(node, reason) { planned.push([node.id, reason]); } },
    jobs: { queued() { dispatches++; return []; } },
    diagnostic: (kind, error, detail) => errors.push([kind, detail?.nodeId]),
  });
  return { runtime, planned, errors, nodes, departed, change() { version++; },
    counts: () => [rounds, releases, dispatches] };
}

test('history gets a turn every four goals, outside the read scope, in original order', async () => {
  const { runtime, planned, counts } = fixture(10);
  const history = tick();
  const scan = runtime.scan();
  assert.equal(runtime.scan(), scan);
  await history;
  assert.equal(planned.length, 4);
  assert.equal(runtime.readScope.active, null);
  await tick();
  assert.equal(planned.length, 8);
  await scan;
  assert.deepEqual(planned.map(([id]) => id), Array.from({ length: 10 }, (_, i) => i));
  assert.deepEqual(counts(), [1, 1, 1]);
});

test('later batches read current goals and departure state and isolate failures', async () => {
  const { runtime, planned, nodes, departed, change, errors } = fixture(10);
  const history = tick();
  const scan = runtime.scan();
  await history;
  nodes[4] = { ...nodes[4], deleted: true };
  nodes[5] = { ...nodes[5], status: 'completed' };
  departed.add(6);
  runtime.learning.pendingTurns = id => { if (id === 7) throw new Error('synthetic'); return []; };
  change();
  await scan;
  assert.deepEqual(planned.slice(4), [[5, 'node_complete'], [6, 'node_leave'], [8, null], [9, null]]);
  assert.deepEqual(errors, [['learning_checkpoint', 7]]);
});

test('coalesce work arriving between batches into one subsequent scan', async () => {
  const { runtime, nodes, change, counts, planned } = fixture(6);
  const history = tick();
  const scan = runtime.scan();
  await history;
  nodes.push({ ...nodes[0], id: 6 });
  change();
  runtime.kick(); runtime.kick();
  await scan;
  await runtime.scanPromise;
  assert.deepEqual(counts(), [2, 2, 2]);
  assert.equal(planned.filter(([id]) => id === 6).length, 1);
});

test('shutdown between batches releases admission and skips remaining goals and dispatch', async () => {
  const { runtime, counts, planned } = fixture(9);
  const history = tick();
  const scan = runtime.scan();
  await history;
  runtime.kick();
  await runtime.close();
  assert.equal(await scan, false);
  assert.deepEqual(counts(), [1, 1, 0]);
  assert.equal(planned.length, 4);
});
