import test from 'node:test';
import assert from 'node:assert/strict';
import { learningFixture } from './fixtures/tree-learning/helpers.mjs';
import { ConsolidationReflection } from '../src/tree/verification.mjs';
import { method } from './fixtures/tree-domain/helpers.mjs';
import { digest } from '../src/tree/contracts.mjs';

// Jobs queued before the upgrade carry the report-only prompt they were frozen with.
function frozenAsBefore(f, job, version) {
  const text = version + '\n升级前冻结的提示词', current = f.jobs.get(job.id);
  f.repo.command('fixtureFreezeOldPrompt', f.cmd({ jobId: job.id, version }), { kind: 'program', id: 'fixture' }, () => {
    f.repo.save('tree_jobs', { ...current, prompt: { ...current.prompt, version, text, hash: digest(text) }, promptHash: digest(text) }, current.revision); return {};
  });
  return f.jobs.get(job.id);
}
function finish(f, job, output, apply) {
  f.jobs.prepare(job.id); f.jobs.submit(job.id);
  f.jobs.receive(job.id, { message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(output) }] }, nativeLogRef: 'synthetic-transition#1', eventsHash: digest(output) });
  assert.equal(f.jobs.validate(job.id).status, 'validated');
  return f.jobs.commit(job.id, apply);
}

test('a consolidation job frozen before the upgrade only updates the summary', async t => {
  const f = learningFixture(t), parent = f.create('合成上级'), node = f.create('合成整理', parent); await f.turn(node, '请继续');
  f.asModel('learning', [node]); const [id] = f.propose(node, { methods: [method([f.ref])] }).methods.itemIds;
  const plan = f.consolidation.plan(node, 'leave_timeout'), frozen = f.consolidation.freeze(plan);
  const enqueued = f.jobs.enqueue({ role: 'consolidation', key: 'transition-summary', nodeIds: [node], input: frozen.input, revisionSet: frozen.revisions, config: f.config(), trigger: { kind: 'leave_timeout', modelSourceTurnId: plan.throughTurnIds.at(-1) } });
  const job = frozenAsBefore(f, enqueued, 'arcfold.tree.consolidation/4.0.0'), source = job.input.sources.find(s => s.role === 'user');
  const reflection = new ConsolidationReflection({ repository: f.repo, consolidation: f.consolidation, resolveSource: f.resolveSource });
  const output = { summary: { oneLine: '合成概况', status: '合成进展', outputs: [], decisions: [], next: '', pending: [] }, broaden: [{ kind: 'method', id, version: 1, toNodeId: parent, reason: '合成理由', sourceIds: [source.id] }], retrospect: { understandings: [], methods: [] } };
  const done = finish(f, job, output, (result, context) => reflection.applyResult(result, context));
  assert.equal(done.status, 'committed'); assert.deepEqual(done.resultRef.moved, []); assert.equal(f.repo.get('tree_items', id).nodeId, node);
  assert.ok(f.repo.get('tree_nodes', node).currentSummaryId);
});
