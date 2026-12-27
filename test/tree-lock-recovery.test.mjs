import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TreeRepository } from '../src/tree/repository.mjs';
import { TreeRuntime } from '../src/tree/runtime.mjs';

function repository(t) {
  const dir = mkdtempSync(join(tmpdir(), 'arcfold-lock-recovery-'));
  const repo = new TreeRepository({ treeFilename: join(dir, 'tree.sqlite'), userId: 'lock-user' });
  t.after(() => { repo.close(); rmSync(dir, { recursive: true, force: true }); });
  return repo;
}
// Fail the named transaction boundary a set number of times, as SQLite does
// when another connection still holds the lock after the busy timeout.
function busy(t, statement, times, errcode = 5) {
  const exec = DatabaseSync.prototype.exec;
  let attempts = 0;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === statement && ++attempts <= times)
      throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode });
    return exec.call(this, sql);
  });
  return () => attempts;
}
const rename = (repo, name) => {
  const node = repo.get('tree_nodes', repo.rootId());
  repo.save('tree_nodes', { ...node, name }, node.revision);
};
const current = repo => repo.get('tree_nodes', repo.rootId()).name;

for (const statement of ['BEGIN IMMEDIATE', 'COMMIT']) {
  test(statement + ' is retried once and the work runs only once', t => {
    const repo = repository(t), attempts = busy(t, statement, 1);
    let runs = 0;
    repo.transaction(() => { runs++; rename(repo, '新名称'); });
    assert.equal(runs, 1);
    assert.equal(attempts(), 2);
    assert.equal(current(repo), '新名称');
  });
  test(statement + ' still fails under a lasting lock and leaves nothing behind', t => {
    const repo = repository(t), before = current(repo);
    busy(t, statement, 2);
    assert.throws(() => repo.transaction(() => rename(repo, '不应保留')), /database is locked/);
    assert.equal(current(repo), before);
    repo.transaction(() => rename(repo, '之后可写'));
    assert.equal(current(repo), '之后可写');
  });
}

test('other database errors are not retried', t => {
  const repo = repository(t), attempts = busy(t, 'COMMIT', 1, 13);
  assert.throws(() => repo.transaction(() => rename(repo, '不应保留')));
  assert.equal(attempts(), 1);
});

test('a rolled back transaction does not leave a stale root id', t => {
  const repo = repository(t), root = repo.rootId();
  assert.throws(() => repo.transaction(() => {
    const meta = repo.meta();
    repo.save('tree_meta', { ...meta, note: 'synthetic' }, meta.revision);
    assert.equal(repo.rootId(), root);
    throw new Error('stop');
  }), /stop/);
  assert.equal(repo.rootId(), root);
});

function owned(consume) {
  const jobs = [
    { id: 'old', role: 'main', status: 'submitted', nativeSessionId: 's', trigger: { nativeSessionId: 's', nativeTurn: 1 } },
    { id: 'other', role: 'main', status: 'submitted', nativeSessionId: 'x', trigger: { nativeSessionId: 'x', nativeTurn: 1 } },
    { id: 'now', role: 'main', status: 'submitted', nativeSessionId: 's', trigger: { nativeSessionId: 's', nativeTurn: 2 } },
  ];
  const moves = [];
  const runtime = Object.assign(Object.create(TreeRuntime.prototype), {
    repo: { list: (_kind, keep) => jobs.filter(keep) },
    owner: { consume },
    jobs: { get: id => jobs.find(j => j.id === id), transition: (...args) => moves.push(args.slice(0, 2)) },
  });
  return { runtime, moves };
}
const events = kind => [
  { seq: 1, type: 'turn/start', data: { turn: 1 } },
  { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind } } },
];
const unknown = () => { throw Object.assign(new Error('no result'), { code: 'RESULT_UNKNOWN' }); };

test('an earlier turn that ended in error releases only its own job', () => {
  const { runtime, moves } = owned(unknown);
  runtime.recoverFailedMain('s', 2, events('error'));
  assert.deepEqual(moves, [['old', 'unknown']]);
});
test('an earlier turn whose result can be read is settled, not marked unknown', () => {
  const seen = [], { runtime, moves } = owned(id => seen.push(id));
  runtime.recoverFailedMain('s', 2, events('error'));
  assert.deepEqual(seen, ['old']);
  assert.deepEqual(moves, []);
});
test('an earlier turn without a recorded error ending blocks the new turn', () => {
  for (const log of [[], events('error').slice(0, 1), events('completed')]) {
    const { runtime, moves } = owned(unknown);
    assert.throws(() => runtime.recoverFailedMain('s', 2, log), { code: 'MAIN_RESULT_UNKNOWN' });
    assert.deepEqual(moves, []);
  }
});
