// Offline only. Never overwrite the source, a backup or the running profile.
// The new reader uses additive records and lazy projections, no destructive rewrite.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync, openSync, closeSync, fsyncSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { TreeRepository } from './repository.mjs';
import { fail } from './contracts.mjs';

function checksum(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
function snapshot(source, target, userId) {
  if (existsSync(target)) fail('EXISTS','Use an empty destination');
  const db = new DatabaseSync(source,{readOnly:true});
  try {
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') fail('DAMAGED','Database integrity check failed');
    if (db.prepare('SELECT user_id FROM schema_meta').get()?.user_id !== userId) fail('WRONG_OWNER','Owner mismatch');
    db.prepare('VACUUM INTO ?').run(target);
  } finally { db.close(); }
  chmodSync(target,0o600);
  const repo = new TreeRepository({treeFilename:target,userId});
  try {
    const unbound = repo.list('tree_nodes').reduce((sum,n)=>sum+(n.modelQuestions?.length ?? 0),0);
    const jobs = repo.list('tree_jobs',j=>['prepared','submitted','unknown','result_received','validated'].includes(j.status));
    const episodes = repo.list('tree_episode_tasks',t=>!['done','completed'].includes(t.status));
    return { unbound, inFlight:jobs.length, unfinished:episodes.length };
  } finally { repo.close(); }
}
export function stageUpgrade(source, directory, userId) {
  mkdirSync(directory,{mode:0o700});
  const baseline = join(directory,'before.sqlite'), candidate = join(directory,'candidate.sqlite');
  const report = snapshot(source,baseline,userId);
  if (report.inFlight) fail('IN_FLIGHT','Reconcile in-flight model jobs before upgrading');
  snapshot(baseline,candidate,userId);
  const manifest = { ...report,before:checksum(baseline),candidate:checksum(candidate) };
  writeFileSync(join(directory,'manifest.json'),JSON.stringify(manifest),{mode:0o600,flag:'wx',flush:true});
  const fd=openSync(directory,'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  return manifest;
}
export function stageRollback(directory, destination, userId) {
  const manifest = JSON.parse(readFileSync(join(directory,'manifest.json'),'utf8'));
  const baseline = join(directory,'before.sqlite');
  if (checksum(baseline) !== manifest.before) fail('BACKUP_CHANGED','Baseline checksum mismatch');
  mkdirSync(destination,{mode:0o700});
  const archive = join(destination,'retained-new.sqlite');
  const report = snapshot(join(directory,'candidate.sqlite'),archive,userId);
  if (report.inFlight) fail('IN_FLIGHT','Reconcile outstanding requests first');
  const restored = join(destination,'restored.sqlite');
  snapshot(baseline,restored,userId);
  return { ...report,retained:checksum(archive),restored:checksum(restored) };
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [action,source,destination,user] = process.argv.slice(2);
  if (!['upgrade','rollback'].includes(action) || !user) throw new Error('upgrade|rollback SOURCE NEW_DIRECTORY OWNER');
  console.log(JSON.stringify((action==='upgrade'?stageUpgrade:stageRollback)(resolve(source),resolve(destination),user)));
}
