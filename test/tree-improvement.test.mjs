import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../src/tree/contracts.mjs';
import { compilePrompt } from '../src/tree/prompts.mjs';
import { integratedFixture } from './fixtures/tree-integration/native.mjs';

test('boot retires unfinished improvement jobs once and preserves historical calls', async t => {
  const f = await integratedFixture(t);
  const root = f.repo.rootId();
  const unfinished = ['queued', 'prepared', 'submitted', 'result_received', 'validated'];
  const historical = ['unknown', 'committed', 'failed'];
  const calls = [];
  f.repo.command('fixtureLegacyImprovement', { requestId: digest('legacy-improvement'), expected: {}, input: {} },
    { kind: 'program', id: 'fixture' }, () => {
      for (const status of [...unfinished, ...historical]) {
        const id = 'legacy-' + status;
        const nativeSessionId = 'native-' + id;
        const input = { sources: [], knownItems: [], legacy: true };
        const row = { id, role: 'improvement', kind: 'improvement', status, scopeKey: root, nodeIds: [root],
          input, inputHash: digest(input), inputRevisionSet: {}, nativeSessionId, invocationIds: [],
          trigger: { kind: 'repair_group', producerRole: 'learning' }, leaseOwner: status === 'queued' ? null : 'old-worker' };
        if (['submitted', 'result_received', 'validated', 'unknown', 'committed'].includes(status)) {
          const invocation = { id: id + '-call', jobId: id, role: 'improvement', nativeSessionId, nativeTurn: 1, nativeStep: 1,
            stepStartSeq: 2, ordinal: 1, modelConfigHash: digest('model'), promptHash: digest('prompt'), inputHash: row.inputHash,
            requestHash: digest(id), allowedTools: [], ledgerRequestId: id + '-request',
            state: ['submitted', 'unknown'].includes(status) ? 'admitted' : 'result_received' };
          calls.push(f.repo.save('tree_invocations', invocation));
          row.invocationIds.push(invocation.id);
        }
        f.repo.save('tree_jobs', row);
      }
      return {};
    });
  const original = new Map(f.repo.list('tree_jobs').map(job => [job.id, job]));

  assert.throws(() => compilePrompt('improvement'), { code: 'OUTPUT_ROLE' });
  assert.throws(() => f.enqueue('improvement'), { code: 'INVALID_FIELD' });
  await f.runtime.recover();
  await f.runtime.idle();
  for (const status of unfinished) {
    const old = original.get('legacy-' + status), job = f.jobs.get(old.id);
    assert.equal(job.status, 'stale');
    assert.equal(job.error.code, 'ROLE_RETIRED');
    assert.equal(job.leaseOwner, null);
    assert.deepEqual(job.input, old.input);
    assert.deepEqual(job.invocationIds, old.invocationIds);
  }
  for (const status of historical) assert.deepEqual(f.jobs.get('legacy-' + status), original.get('legacy-' + status));
  for (const call of calls) assert.deepEqual(f.repo.get('tree_invocations', call.id), call);
  assert.equal(f.requests.length, 0);

  const afterFirstBoot = f.repo.list('tree_jobs');
  await f.shutdown();
  const restarted = await integratedFixture(t, undefined, { root: f.root, evidenceName: 'after-improvement-retired.json' });
  await restarted.runtime.recover();
  await restarted.runtime.idle();
  assert.deepEqual(restarted.repo.list('tree_jobs'), afterFirstBoot);
  assert.equal(restarted.requests.length, 0);
});
