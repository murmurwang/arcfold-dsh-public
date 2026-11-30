import test from 'node:test';
import assert from 'node:assert/strict';
import { learningFixture } from './fixtures/tree-learning/helpers.mjs';
import { WriterRouter } from '../src/tree/learning.mjs';

test('explicit main script request creates one draft and owned job per native call, never runs it', async t => {
  const f = learningFixture(t), node = f.create('我请求脚本'), turn = await f.turn(node), sources = f.experience.material(turn).sources;
  const job = f.jobs.enqueue({ role: 'main', key: 'request-fixture', nodeIds: [node], config: f.config(), revisionSet: {}, trigger: { kind: 'user_turn', producerRole: 'user', origin: 'user', nativeSessionId: turn.sessionId, nativeTurn: turn.nativeTurn },
    input: { scope: { nodeIds: [node], ancestorPaths: [[f.repo.rootId(), node]], treeRevision: f.repo.meta().treeRevision }, sources, knownItems: [], allowedIds: { nodeIds: [node], fileIds: [], subjectIds: [] }, changeReceipts: [] } });
  const router = new WriterRouter({ repository: f.repo, jobs: f.jobs, modelConfig: f.config, artifacts: { resolveSource: f.resolveSource } });
  const input = { purpose: '把合成任务列表整理为 Markdown', evidenceIds: [sources.find(s => s.role === 'user').id], fileRefs: [] }, context = { job, callId: 'actual-call-fixture', nodeId: node };
  assert.throws(() => router.request({ ...input, fileRefs: ['tasks.json'] }, context), { code: 'WRITER_REQUEST_SOURCE' });
  assert.equal(f.repo.list('tree_jobs', j => j.role === 'script_writer').length, 0, 'Unregistered file references cannot start an author');
  const result = router.request(input, context); assert.equal(result.state, 'queued'); assert.deepEqual(router.request(input, context), result);
  assert.equal(f.repo.get('tree_items', result.methodId).lifecycle, 'draft'); assert.equal(f.repo.list('tree_jobs', j => j.role === 'script_writer').length, 1); assert.equal(f.repo.list('tree_script_runs').length, 0);
  assert.throws(() => router.request({ ...input, purpose: '不同请求' }, context), { code: 'IDEMPOTENCY_CONFLICT' });
  assert.throws(() => router.request(input, { ...context, job: { ...job, role: 'learning' } }), { code: 'MAIN_REQUIRED' });
  f.jobs.prepare(result.jobId); f.jobs.submit(result.jobId); f.jobs.transition(result.jobId, 'unknown');
  assert.equal(router.activateReady(result.methodId, 1).state, 'unknown'); assert.equal(f.repo.get('tree_items', result.methodId).lifecycle, 'draft');
});
