import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TreeRepository } from '../src/tree/repository.mjs';
import { TreeRuntime } from '../src/tree/runtime.mjs';

// 161: on 12/17 test 2's host exited when a background job failed and its
// diagnostic could not be written because tree.sqlite stayed locked past the
// 10 s busy timeout. The write threw inside a .catch, became an unhandled
// error and the boot module exited the process.

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'arcfold-tree-lock-'));
  const repo = new TreeRepository({ treeFilename: join(dir, 'tree.sqlite'), userId: 'lock-user' });
  t.after(() => { repo.close(); rmSync(dir, { recursive: true, force: true }); });
  const runtime = Object.assign(Object.create(TreeRuntime.prototype), { repo });
  return { repo, runtime };
}
const saved = repo => Object.values(repo.meta().runtimeDiagnostics ?? {});
function quietStderr(t) {
  const lines = [], error = console.error;
  console.error = (...args) => lines.push(args.join(' '));
  t.after(() => { console.error = error; });
  return lines;
}

test('a diagnostic written while another connection holds the lock does not throw and is saved later', async t => {
  const { repo, runtime } = setup(t), stderr = quietStderr(t);
  const unhandled = [];
  const onUnhandled = error => unhandled.push(error);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  const lock = new DatabaseSync(repo.filename);
  lock.exec('BEGIN EXCLUSIVE');
  // The same shape as runtime.mjs: a background job fails and its .catch records it.
  await Promise.reject(Object.assign(new Error('worker failed'), { code: 'WORKER' }))
    .catch(error => runtime.diagnostic('job_worker', error, { jobId: 'job-1' }));
  lock.exec('ROLLBACK'); lock.close();
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(unhandled, []);
  assert.equal(saved(repo).length, 0, 'nothing could be written while locked');
  assert.equal(stderr.length, 1);
  assert.match(stderr[0], /runtime diagnostic not saved/);
  assert.match(stderr[0], /job-1/);

  runtime.diagnostic('job_scan', new Error('next one'));
  assert.deepEqual(saved(repo).map(d => d.kind).sort(), ['job_scan', 'job_worker']);
  assert.equal(saved(repo).find(d => d.kind === 'job_worker').jobId, 'job-1');
  assert.deepEqual(runtime.pendingDiagnostics, []);
});

test('without a lock diagnostics are saved exactly as before', t => {
  const { repo, runtime } = setup(t);
  runtime.diagnostic('job_worker', Object.assign(new Error('a'), { code: 'X' }), { jobId: 'j' });
  runtime.diagnostic('job_worker', Object.assign(new Error('a'), { code: 'X' }), { jobId: 'j' });
  const rows = saved(repo);
  assert.equal(rows.length, 1, 'a repeated identical diagnostic is one entry');
  assert.deepEqual({ ...rows[0], at: undefined }, { kind: 'job_worker', code: 'X', message: 'a', jobId: 'j', at: undefined });
});

test('the in-memory backlog is bounded and the dropped count is recorded', t => {
  const { repo, runtime } = setup(t);
  quietStderr(t);
  const command = repo.command;
  repo.command = () => { throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR' }); };
  const limit = TreeRuntime.PENDING_DIAGNOSTICS;
  for (let i = 0; i < limit + 7; i++) runtime.diagnostic('job_worker', new Error(`failure ${i}`));
  assert.equal(runtime.pendingDiagnostics.length, limit);
  assert.equal(runtime.droppedDiagnostics, 7);
  assert.equal(runtime.pendingDiagnostics[0].record.message, 'failure 7', 'the oldest were dropped');
  repo.command = command;
  runtime.diagnostic('job_scan', new Error('recovered'));
  const rows = saved(repo);
  assert.equal(rows.filter(d => d.kind === 'job_worker').length, limit);
  assert.equal(rows.find(d => d.kind === 'diagnostics_dropped').count, 7);
  assert.equal(runtime.droppedDiagnostics, 0);
});

test('a backlog is not lost when the next diagnostic repeats an earlier one', t => {
  const { repo, runtime } = setup(t);
  quietStderr(t);
  runtime.diagnostic('job_worker', new Error('same'));
  const command = repo.command;
  repo.command = () => { throw new Error('database is locked'); };
  runtime.diagnostic('job_worker', new Error('waiting'));
  repo.command = command;
  runtime.diagnostic('job_worker', new Error('same'));
  assert.deepEqual(saved(repo).map(d => d.message).sort(), ['same', 'waiting']);
});
