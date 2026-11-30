import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeFixture } from './fixtures/tree-model/native.mjs';
import { minimal } from './fixtures/tree-model/contracts.mjs';
import { deferredLearning } from '../src/tree/jobs.mjs';
import { compactLearningSource, LEARNING_TOOL_SOURCE_CHARS } from '../src/tree/experience.mjs';

// The provider's actual wording when the learning input exceeded the window.
const refusal = { httpError: { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'context_length_exceeded: Your input exceeds the context window of this model. Please adjust your input and try again.' } } } };
const otherError = { httpError: { status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'Unsupported synthetic parameter' } } } };

test('a learning request refused for context size is a known failure and recovery does not resend it', async t => {
  const f = await nativeFixture(t, ({ role }) => role === 'learning' ? refusal : minimal[role], { nativeModels: true });
  const job = await f.owner.run(f.enqueue('learning').id);
  assert.equal(job.status, 'failed', JSON.stringify(job.error)); assert.equal(job.error.code, 'CONTEXT_WINDOW_EXCEEDED'); assert.equal(job.providerRejected, true);
  assert.match(job.error.message, /context_length_exceeded/); assert.ok(job.nativeLogRef); assert.ok(job.eventsHash);
  assert.equal(deferredLearning(job), true);
  const record = f.nativeRecords.get(f.repo.get('tree_invocations', job.invocationIds[0]).ledgerRequestId);
  assert.equal(record.status, 'failed'); assert.equal(record.finish, 'error');
  const sent = f.requests.length;
  await f.owner.recover(); await f.owner.run(job.id);
  assert.equal(f.requests.length, sent); assert.equal(f.jobs.get(job.id).status, 'failed');
  const next = f.jobs.prepare(f.enqueue('learning').id);
  assert.equal(next.status, 'prepared');
});

test('a refusal previously left unknown is recognized from its durable records on recovery', async t => {
  const f = await nativeFixture(t, ({ role }) => role === 'learning' ? refusal : minimal[role], { nativeModels: true });
  const record = f.jobs.failRejected.bind(f.jobs);
  f.jobs.failRejected = () => { throw Object.assign(new Error('Synthetic interruption before recording the refusal'), { code: 'RESULT_UNKNOWN' }); };
  const uncertain = await f.owner.run(f.enqueue('learning').id);
  assert.equal(uncertain.status, 'unknown');
  assert.throws(() => f.jobs.prepare(f.enqueue('learning').id), { code: 'LEARNING_UNKNOWN' });
  f.jobs.failRejected = record; const sent = f.requests.length;
  const resolved = (await f.owner.recover()).find(r => r.id === uncertain.id);
  assert.equal(resolved.status, 'failed'); assert.equal(resolved.providerRejected, true); assert.equal(f.requests.length, sent);
});

test('other durably ended provider errors become known learning failures', async t => {
  const f = await nativeFixture(t, ({ role }) => role === 'learning' ? otherError : minimal[role], { nativeModels: true });
  const job = await f.owner.run(f.enqueue('learning').id);
  assert.equal(job.status, 'failed'); assert.equal(job.error.code, 'LEARNING_PROVIDER_ERROR'); assert.equal(job.providerRejected, undefined); assert.equal(deferredLearning(job), false);
  assert.equal(f.jobs.prepare(f.enqueue('learning').id).status, 'prepared');
});

test('long tool output is kept by reference in learning input; wording and short output stay original', () => {
  const ref = { sessionId: 'synthetic', seq: 1, sha256: 'a'.repeat(64) };
  const long = { id: 't1', role: 'tool', origin: 'tool', ref, sha256: 'b'.repeat(64), text: 'x'.repeat(LEARNING_TOOL_SOURCE_CHARS + 1), content: [{ type: 'text', text: 'x'.repeat(LEARNING_TOOL_SOURCE_CHARS + 1) }] };
  const compact = compactLearningSource(long);
  assert.deepEqual(compact.elided, { chars: LEARNING_TOOL_SOURCE_CHARS + 1, sha256: long.sha256 }); assert.deepEqual(compact.ref, ref); assert.equal(compact.id, 't1');
  assert.ok(compact.text.length < 100); assert.deepEqual(compact.content, [{ type: 'text', text: compact.text }]);
  const short = { ...long, text: 'ok', content: [{ type: 'text', text: 'ok' }] }, user = { ...long, role: 'user', origin: 'user' };
  assert.equal(compactLearningSource(short), short); assert.equal(compactLearningSource(user), user);
});
