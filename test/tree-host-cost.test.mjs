import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TreeRepository } from '../src/tree/repository.mjs';
import { TreeRuntime } from '../src/tree/runtime.mjs';
import { TreeModelOwner } from '../src/tree/model-owner.mjs';
import { canonicalJson, jsonClone, sortedJson } from '../src/store.mjs';

function repository(t) {
  const dir = mkdtempSync(join(tmpdir(), 'arcfold-host-cost-'));
  const repo = new TreeRepository({ treeFilename: join(dir, 'tree.sqlite'), userId: 'cost-user' });
  t.after(() => { repo.close(); rmSync(dir, { recursive: true, force: true }); });
  return repo;
}

test('the root id is read again only after the metadata record changes', t => {
  const repo = repository(t), root = repo.rootId();
  const read = t.mock.method(repo, 'meta');
  for (let i = 0; i < 50; i++) assert.equal(repo.rootId(), root);
  assert.equal(read.mock.callCount(), 0);
  repo.transaction(() => { const meta = repo.meta(); repo.save('tree_meta', { ...meta, note: 'synthetic' }, meta.revision); });
  const before = read.mock.callCount();
  assert.equal(repo.rootId(), root);
  assert.equal(repo.rootId(), root);
  assert.equal(read.mock.callCount(), before + 1);
});

test('sorting an already checked value gives the same text as canonicalJson', () => {
  const value = { b: [{ z: 1, a: null }], a: { d: '字', c: [true, 1.5] } };
  assert.equal(sortedJson(jsonClone(value)), canonicalJson(value));
});

function runtime(repo, options = {}) {
  return new TreeRuntime({ repository: repo, host: { sessions: { get: () => undefined, flush: async () => true }, ...options.host }, createUserMessage: x => x, defineTool: x => x,
    modelConfig: {}, jobs: { repo }, owner: { recover: async () => [], close: async () => {} }, nativeModels: options.nativeModels });
}
test('foreground requests keep their places while one background job runs', t => {
  const native = runtime(repository(t), { nativeModels: true });
  assert.equal(native.requestSlots.limit, 3);
  assert.equal(native.workerSlots.limit, 1);
  assert.notEqual(native.workerSlots, native.requestSlots);
  const metered = runtime(repository(t));
  assert.equal(metered.requestSlots.limit, 2);
  assert.equal(metered.workerSlots, metered.requestSlots);
});

test('the saved log must still begin with everything observed, across comparison batches', async t => {
  const seen = Array.from({ length: 300 }, (_, i) => ({ seq: i, type: 'synthetic', data: { i } }));
  const run = events => {
    const r = runtime(repository(t), { host: { sessionPersistence: { open: async () => ({ read: async () => ({ events }), close: async () => {} }) } } });
    return r.freezeSession({ id: 's', snapshotEvents: () => seen });
  };
  const longer = [...jsonClone(seen), { seq: 300, type: 'synthetic', data: {} }];
  assert.equal(await run(longer), longer);
  for (const at of [0, 127, 128, 299]) {
    const changed = jsonClone(longer); changed[at].data.i = -1;
    await assert.rejects(run(changed), { code: 'NATIVE_NOT_DURABLE' });
  }
  await assert.rejects(run(seen.slice(0, 299)), { code: 'NATIVE_NOT_DURABLE' });
});

test('recovery reuses a log it has just read and otherwise opens the file', async () => {
  let opened = 0;
  const owner = Object.assign(Object.create(TreeModelOwner.prototype), { host: { sessions: { get: () => undefined },
    sessionPersistence: { open: async () => { opened++; return { read: async () => ({ events: ['file'] }), close: async () => {} }; } } } });
  assert.deepEqual(await owner.readEvents('s', undefined, () => ['kept']), ['kept']);
  assert.equal(opened, 0);
  assert.deepEqual(await owner.readEvents('s', undefined, () => undefined), ['file']);
  assert.equal(opened, 1);
});
