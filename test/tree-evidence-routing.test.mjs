import test from 'node:test';
import assert from 'node:assert/strict';
import { evidenceResolver } from '../src/tree/signals.mjs';
import { digest } from '../src/tree/contracts.mjs';

test('native evidence keeps native validation without loading tree metadata', () => {
  const ref = { sessionId: 'session-1' };
  let reads = 0;
  const resolve = evidenceResolver({ rootId() { reads++; return 'root'; } }, value => {
    assert.equal(value, ref);
    return null;
  });
  assert.equal(resolve(ref), null);
  assert.equal(reads, 0);
});

test('UI evidence requires the current root, user action and exact digest', () => {
  let root = 'a';
  const event = { ordinal: 3, actor: { kind: 'user' }, commandType: 'rename', entityIds: ['n'], receiptId: 'r' };
  const resolve = evidenceResolver({
    rootId: () => root,
    list: (kind, predicate) => [event].filter(predicate),
    get: () => ({ result: {} }),
  }, () => 'native');
  const ref = { sessionId: 'arcfold-ui:a', seq: 3, sha256: digest(event) };
  assert.equal(resolve(ref).origin, 'ui');
  assert.equal(resolve({ ...ref, sha256: 'wrong' }), null);
  assert.equal(resolve({ ...ref, seq: 4 }), null);
  event.actor.kind = 'program';
  assert.equal(resolve({ ...ref, sha256: digest(event) }), null);
  root = 'ab';
  assert.equal(resolve(ref), 'native');
});
