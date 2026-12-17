import test from 'node:test';
import assert from 'node:assert/strict';
import { NativeSources } from '../src/tree/experience.mjs';
import { digest } from '../src/tree/contracts.mjs';

// canonicalJson sorts keys, so a hashed event serialises starting with "data";
// plain copies keep insertion order and start with "seq".
// 162: the same frozen native event used to be hashed again for every source
// lookup and projection, about 42% of the host main thread on test 2.

const SESSION = 'session-digest';
const MARK = 'digest-marker';
function log(count, tag = MARK) {
  return Array.from({ length: count }, (_, seq) => seq % 2
    ? { seq, type: 'assistant/message', time: 1000 + seq, data: { message: { role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text: `${tag} 回答 ${seq}` }] } } }
    : { seq, type: 'user/message', time: 1000 + seq, data: { id: `m${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `${tag} 问题 ${seq}` }] } });
}
const refOf = (events, seq) => ({ sessionId: SESSION, seq, ...(events[seq].type === 'user/message' ? { messageId: events[seq].data.id } : {}), sha256: digest(events[seq]) });
function harness(events, revoked = () => false) {
  const state = { events };
  const sources = new NativeSources({ isRevoked: revoked, readSession: id => ({ sessionId: id, durable: true, events: state.events }) });
  return { sources, state };
}
function countHashes(run, mark = MARK) {
  const stringify = JSON.stringify; let count = 0;
  JSON.stringify = (...args) => { const out = stringify(...args); if (typeof out === 'string' && out.startsWith('{"data":') && out.includes(mark)) count++; return out; };
  try { run(); } finally { JSON.stringify = stringify; }
  return count;
}

test('each frozen event is hashed once across lookups, projections and repeated calls', () => {
  const events = log(20), refs = events.map((_, seq) => refOf(events, seq)), { sources } = harness(events);
  const expected = refs.map(ref => sources.resolve(ref));
  const hashes = countHashes(() => {
    for (let round = 0; round < 5; round++) {
      assert.deepEqual(refs.map(ref => sources.resolve(ref)), expected);
      assert.deepEqual(sources.resolveMany(refs), expected);
    }
  });
  assert.equal(hashes, 0, 'already hashed during the first pass');
  const fresh = harness(events).sources;
  assert.equal(countHashes(() => { fresh.resolveMany(refs); fresh.resolveMany(refs); }), 20, 'one hash per event, not per use');
});

test('cached results equal uncached ones, including the reference checksum', () => {
  const events = log(10), { sources } = harness(events);
  for (let seq = 0; seq < 10; seq++) {
    const source = sources.resolve(refOf(events, seq));
    assert.equal(source.sha256, digest(events[seq]));
    assert.deepEqual(source.ref, refOf(events, seq));
  }
});

test('an appended log hashes its new copy, and tampered or revoked references stay unavailable', () => {
  const first = log(6), { sources, state } = harness(first, ref => ref.seq === 3);
  assert.ok(sources.resolve(refOf(first, 2)));
  assert.equal(sources.resolve(refOf(first, 3)), null, 'revoked');
  assert.equal(sources.resolve({ ...refOf(first, 2), sha256: 'b'.repeat(64) }), null, 'checksum mismatch');
  const second = log(8, 'second-marker');
  state.events = second;
  assert.equal(sources.resolve(refOf(first, 2)), null, 'the old checksum does not match the new copy');
  const ref = refOf(second, 7);
  const hashes = countHashes(() => assert.ok(sources.resolve(ref)), 'second-marker');
  assert.equal(hashes, 1);
});

test('events not frozen by the source reader are always hashed afresh', () => {
  const events = log(4), { sources } = harness(events);
  const outside = structuredClone(events[1]);
  const before = sources.ref(SESSION, outside).sha256;
  outside.data.message.content[0].text = `${MARK} changed`;
  assert.notEqual(sources.ref(SESSION, outside).sha256, before);
  assert.equal(sources.ref(SESSION, outside).sha256, digest(outside));
});
