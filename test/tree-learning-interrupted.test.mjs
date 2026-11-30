import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeFixture } from './fixtures/tree-model/native.mjs';
import { minimal } from './fixtures/tree-model/contracts.mjs';
import { deferredLearning, interruptedLearning } from '../src/tree/jobs.mjs';

const quit = () => Object.assign(new Error('session "synthetic": flush on a closed handle'), { code: 'HOST_ERROR' });

// The host stops after a learning job's result is in memory but before the
// result is durable; durable reports whether the native log still holds it.
async function stopAfterRequest(f, durable) {
  const id = f.enqueue('learning').id, flush = f.ctx.sessions.flush.bind(f.ctx.sessions);
  f.ctx.sessions.flush = async session => {
    const answered = f.jobs.get(id).status === 'submitted' && f.requests.length > 0;
    const ok = !answered || durable ? await flush(session) : true; return answered ? false : ok;
  };
  const job = await f.owner.run(id);
  f.ctx.sessions.flush = flush;
  return job;
}

test('a learning stopped before its request was released is resolved as not sent on recovery', async t => {
  const f = await nativeFixture(t, ({ role }) => minimal[role], { nativeModels: true });
  const job = f.enqueue('learning'); f.jobs.prepare(job.id); f.jobs.submit(job.id);
  f.jobs.transition(job.id, 'unknown', { error: { code: 'HOST_ERROR', message: quit().message } });
  const next = f.enqueue('learning');
  // While the host is running an uncertain learning still blocks its node.
  assert.throws(() => f.jobs.prepare(next.id), { code: 'LEARNING_UNKNOWN' });
  const sent = f.requests.length;
  const resolved = (await f.owner.recover()).find(r => r.id === job.id);
  assert.equal(resolved.status, 'failed'); assert.equal(resolved.interrupted.code, 'LEARNING_INTERRUPTED'); assert.equal(resolved.nodeId, f.repo.rootId());
  const after = f.jobs.get(job.id);
  assert.equal(after.notSent, true); assert.equal(interruptedLearning(after), true); assert.equal(deferredLearning(after), false);
  assert.equal(f.requests.length, sent);
  assert.equal(f.jobs.prepare(next.id).status, 'prepared');
});

test('an empty native log left by the stop is also resolved as not sent', async t => {
  const f = await nativeFixture(t, ({ role }) => minimal[role], { nativeModels: true });
  const job = f.enqueue('learning'); f.jobs.prepare(job.id); f.jobs.submit(job.id);
  f.jobs.transition(job.id, 'unknown', { error: { code: 'HOST_ERROR', message: quit().message } });
  f.owner.readEvents = async () => [];
  const resolved = (await f.owner.recover()).find(r => r.id === job.id);
  assert.equal(resolved.status, 'failed', JSON.stringify(resolved)); assert.equal(resolved.interrupted.code, 'LEARNING_INTERRUPTED');
});

test('a learning whose request was released but left no durable result is lost and never resent', async t => {
  const f = await nativeFixture(t, ({ role }) => minimal[role], { nativeModels: true });
  const job = await stopAfterRequest(f, false);
  assert.equal(job.status, 'unknown'); assert.equal(job.invocationIds.length, 1);
  const sent = f.requests.length;
  f.owner.readEvents = async () => [];
  const resolved = (await f.owner.recover()).find(r => r.id === job.id);
  assert.equal(resolved.status, 'failed'); assert.equal(resolved.interrupted.code, 'RESULT_LOST');
  const after = f.jobs.get(job.id);
  assert.equal(after.resultLost, true); assert.equal(interruptedLearning(after), false); assert.equal(deferredLearning(after), false);
  await f.owner.run(job.id);
  assert.equal(f.requests.length, sent);
  assert.equal(f.jobs.prepare(f.enqueue('learning').id).status, 'prepared');
});

test('an uncertain learning whose input reached the native session keeps the unknown protection', async t => {
  const f = await nativeFixture(t, ({ role }) => minimal[role], { nativeModels: true });
  const job = await stopAfterRequest(f, false);
  const own = { type: 'user/message', seq: 1, data: { source: { kind: 'arcfold/tree-job', jobId: job.id } } };
  f.owner.readEvents = async () => [own];
  const resolved = (await f.owner.recover()).find(r => r.id === job.id);
  assert.equal(resolved.status, 'unknown'); assert.equal(resolved.interrupted, undefined);
});

// A native log whose only turn carrying this job ended with `ending`.
const turnLog = (jobId, ending) => [
  { type: 'turn/start', seq: 1, data: { turn: 1 } },
  { type: 'user/message', seq: 2, data: { source: { kind: 'arcfold/tree-job', jobId } } },
  { type: 'request/header', seq: 3, data: {} },
  { type: 'turn/end', seq: 4, data: { turn: 1, reason: ending } }];
const disposed = { kind: 'aborted', reason: { kind: 'disposed' } };

test('a sent learning whose turn the host disposed without an answer is lost and never resent', async t => {
  const f = await nativeFixture(t, ({ role }) => minimal[role], { nativeModels: true });
  const job = await stopAfterRequest(f, false);
  assert.equal(job.status, 'unknown'); assert.equal(job.invocationIds.length, 1);
  const sent = f.requests.length;
  f.owner.readEvents = async () => turnLog(job.id, disposed);
  const resolved = (await f.owner.recover()).find(r => r.id === job.id);
  assert.equal(resolved.status, 'failed'); assert.equal(resolved.interrupted.code, 'RESULT_LOST');
  assert.equal(interruptedLearning(f.jobs.get(job.id)), false);
  await f.owner.run(job.id); assert.equal(f.requests.length, sent);
  assert.equal(f.jobs.prepare(f.enqueue('learning').id).status, 'prepared');
});

test('an unsent learning whose turn the host disposed is resolved as not sent', async t => {
  const f = await nativeFixture(t, ({ role }) => minimal[role], { nativeModels: true });
  const job = f.enqueue('learning'); f.jobs.prepare(job.id); f.jobs.submit(job.id);
  f.jobs.transition(job.id, 'unknown', { error: { code: 'HOST_ERROR', message: quit().message } });
  f.owner.readEvents = async () => turnLog(job.id, disposed);
  const resolved = (await f.owner.recover()).find(r => r.id === job.id);
  assert.equal(resolved.status, 'failed'); assert.equal(resolved.interrupted.code, 'LEARNING_INTERRUPTED');
  assert.equal(interruptedLearning(f.jobs.get(job.id)), true);
});

for (const [name, ending] of [['an error', { kind: 'error', error: { code: 'PROVIDER', message: 'Unsupported synthetic parameter' } }],
  ['a user cancellation', { kind: 'aborted', reason: { kind: 'user', message: 'Synthetic cancellation' } }]])
  test(`a sent learning whose turn ended with ${name} keeps the unknown protection`, async t => {
    const f = await nativeFixture(t, ({ role }) => minimal[role], { nativeModels: true });
    const job = await stopAfterRequest(f, false);
    f.owner.readEvents = async () => turnLog(job.id, ending);
    const resolved = (await f.owner.recover()).find(r => r.id === job.id);
    assert.equal(resolved.status, 'unknown'); assert.equal(resolved.interrupted, undefined);
  });

test('a disposed turn that recorded an answer is not taken as lost', async t => {
  const f = await nativeFixture(t, ({ role }) => minimal[role], { nativeModels: true });
  const job = await stopAfterRequest(f, false), log = turnLog(job.id, disposed);
  log.splice(3, 0, { type: 'assistant/message', seq: 3.5, data: { content: [] } });
  f.owner.readEvents = async () => log;
  const resolved = (await f.owner.recover()).find(r => r.id === job.id);
  assert.equal(resolved.status, 'unknown'); assert.equal(resolved.interrupted, undefined);
});
