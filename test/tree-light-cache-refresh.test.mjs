import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { TreeRepository } from '../src/tree/repository.mjs';

// 162: after a rollback or another connection's write the light list cache used
// to be rebuilt from every row (about 6.5 s of 30 s on test 2). It now re-reads
// only records whose revision or update time changed.

function repository(t) {
  const dir = mkdtempSync(join(tmpdir(), 'arcfold-light-refresh-'));
  const repo = new TreeRepository({ treeFilename: join(dir, 'tree.sqlite'), userId: 'light-refresh-user' });
  t.after(() => { repo.close(); rmSync(dir, { recursive: true, force: true }); });
  return repo;
}
const job = (i, extra = {}) => ({ id: `job-${String(i).padStart(4, '0')}`, kind: 'learning', role: 'learning', scopeKey: `node-${i % 5}`,
  inputHash: `hash-${i}`, status: i % 4 ? 'committed' : 'queued', nodeIds: [`node-${i % 5}`], enqueuedOrder: i,
  trigger: { turnId: `turn-${i}`, nativeSessionId: 's', nativeTurn: i }, input: { turnId: `turn-${i}`, context: 'x'.repeat(2000), sources: [{ text: 'x'.repeat(1000) }] },
  inputRevisionSet: { a: i }, nativeMessage: { content: 'y'.repeat(3000) }, prompt: { text: 'z'.repeat(1000) }, ...extra });
function seed(repo, count) { repo.transaction(() => { for (let i = 0; i < count; i++) repo.save('tree_jobs', job(i)); }); }
const all = repo => repo.list('tree_jobs');
const predicates = [j => j.status === 'queued', j => j.nodeIds.includes('node-2'), j => j.enqueuedOrder % 7 === 0, () => true];
const same = repo => { for (const p of predicates) assert.deepEqual(repo.list('tree_jobs', p), all(repo).filter(p)); };
function lightParses(run) {
  const parse = JSON.parse; let count = 0;
  JSON.parse = (text, ...rest) => { if (typeof text === 'string' && text.includes('"scopeKey"') && !text.includes('yyyy')) count++; return parse(text, ...rest); };
  try { run(); } finally { JSON.parse = parse; }
  return count;
}

test('another connection writing one record re-reads only that record', t => {
  const repo = repository(t); seed(repo, 200);
  same(repo);
  const other = new TreeRepository({ treeFilename: repo.filename, userId: repo.userId });
  t.after(() => other.close());
  const five = other.get('tree_jobs', 'job-0005');
  other.transaction(() => {
    other.save('tree_jobs', { ...five, status: 'queued' }, five.revision);
    other.save('tree_jobs', job(500, { status: 'queued' }));
  });
  const parses = lightParses(() => assert.ok(repo.list('tree_jobs', j => j.status === 'queued').some(j => j.id === 'job-0005')));
  assert.equal(parses, 2, 'the changed and the new record only');
  same(repo);
});

test('a rollback refreshes only what the rolled-back transaction touched', t => {
  const repo = repository(t); seed(repo, 100);
  same(repo);
  const one = repo.get('tree_jobs', 'job-0001');
  assert.throws(() => repo.transaction(() => {
    repo.save('tree_jobs', { ...one, status: 'queued' }, one.revision);
    repo.save('tree_jobs', job(900, { status: 'queued' }));
    throw new Error('roll back');
  }), /roll back/);
  const parses = lightParses(() => {
    const queued = repo.list('tree_jobs', j => j.status === 'queued').map(j => j.id);
    assert.ok(!queued.includes('job-0001') && !queued.includes('job-0900'));
  });
  assert.equal(parses, 1, 'the restored record only; the never-committed insert is dropped');
  same(repo);
});

test('a record deleted by another connection disappears from filtered lists', t => {
  const repo = repository(t); seed(repo, 20);
  same(repo);
  const raw = new DatabaseSync(repo.filename);
  raw.prepare("DELETE FROM records WHERE kind='tree_jobs' AND id='job-0004'").run();
  raw.close();
  assert.equal(lightParses(() => assert.ok(!repo.list('tree_jobs', () => true).some(j => j.id === 'job-0004'))), 0);
  same(repo);
});
