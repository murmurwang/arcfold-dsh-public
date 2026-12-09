import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import Local from '@deepseek-ai/dsh-fs-local';
import { processPolicy, protectedFileSystemClass } from '../src/tree/host-process.mjs';

const options = { skip: process.platform !== 'darwin', timeout: 10000 };
const denied = { code: 'FS_SANDBOX_DENIED' };
const fakeProvider = new URL('./fixtures/tree-host/filesystem-worker-fixture.mjs', import.meta.url).href;
const hostProcess = new URL('../src/tree/host-process.mjs', import.meta.url).href;

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'arcfold-fs-worker-')));
  const workspace = join(root, 'workspace'), secondWorkspace = join(root, 'second-workspace');
  const protectedRoot = join(root, 'private'), runtimeRoot = join(root, 'runtime');
  const immutable = join(workspace, 'immutable');
  await Promise.all([workspace, secondWorkspace, protectedRoot, runtimeRoot].map(path => mkdir(path)));
  await mkdir(immutable);
  t.after(() => rm(root, { recursive: true, force: true }));
  function policy(cwd, mode = 'workspace-write') {
    return processPolicy({ workspace: cwd, protectedRoots: [protectedRoot], runtimeRoot, immutableRoots: [immutable],
      sessionPolicy: { mode, workspaceRoot: cwd }, authorizedWriteRoots: [cwd] });
  }
  return { root, workspace, secondWorkspace, protectedRoot, policy, immutable };
}

async function gone(pid) {
  for (let attempt = 0; attempt < 100; attempt++) {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
    await delay(20);
  }
  assert.fail('Filesystem worker still exists');
}

test('a policy keeps one worker, with concurrent replies and fresh providers, then retires it after the last request', options, async t => {
  const { workspace, secondWorkspace, policy } = await setup(t);
  let cwd = workspace;
  const Protected = protectedFileSystemClass(class {}, { readPolicy: () => policy(cwd),
    cordisUrl: fakeProvider, fileSystemUrl: fakeProvider });
  t.after(() => Protected.closeWorker());
  const fs = new Protected();
  const initial = await fs.readText('initial');
  const slow = fs.readText('slow');
  const fast = await Promise.race([slow, fs.readText('fast')]);
  assert.deepEqual(fast, { ...initial, operation: 'fast' });
  assert.equal(fast.calls, 1);
  cwd = secondWorkspace;
  const next = await fs.readText('new workspace');
  assert.equal(next.cwd, secondWorkspace);
  assert.notEqual(next.pid, initial.pid);
  assert.deepEqual(await slow, { ...initial, operation: 'slow' });
  await gone(initial.pid);
  Protected.closeWorker();
  await gone(next.pid);
});

test('cancellation and oversized replies spare peers, and worker death allows a fresh worker', options, async t => {
  const { workspace, policy } = await setup(t);
  const Protected = protectedFileSystemClass(class {}, { readPolicy: () => policy(workspace),
    cordisUrl: fakeProvider, fileSystemUrl: fakeProvider });
  t.after(() => Protected.closeWorker());
  const fs = new Protected();
  const { pid } = await fs.readText('initial');
  const controller = new AbortController();
  const cancel = assert.rejects(fs.readText('stall', controller.signal), { name: 'AbortError' });
  const stalled = assert.rejects(fs.readText('stall'), denied);
  assert.equal((await fs.readText('peer')).pid, pid);
  controller.abort();
  await cancel;
  assert.equal((await fs.readText('another peer')).pid, pid);
  process.kill(pid, 'SIGKILL');
  await stalled;
  const fresh = await fs.readText('recovery');
  assert.notEqual(fresh.pid, pid);
  await Promise.all([
    assert.rejects(fs.readText('oversized'), /exceeded output limit/),
    fs.readText('unaffected').then(reply => assert.equal(reply.pid, fresh.pid)),
  ]);
});

test('timeout rejects every in-flight request and the next operation starts a fresh worker', options, async t => {
  const { workspace, policy } = await setup(t);
  const Protected = protectedFileSystemClass(class {}, { readPolicy: () => policy(workspace),
    cordisUrl: fakeProvider, fileSystemUrl: fakeProvider });
  t.after(() => Protected.closeWorker());
  const fs = new Protected();
  const { pid } = await fs.readText('initial');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = assert.rejects(fs.readText('stall'), /Filesystem request timed out/);
  const second = assert.rejects(fs.readText('stall'), /Filesystem request timed out/);
  // Wait for a third reply to establish that both queued requests were sent.
  assert.equal((await fs.readText('ready')).pid, pid);
  t.mock.timers.tick(30000);
  t.mock.timers.reset();
  await Promise.all([first, second]);
  assert.notEqual((await fs.readText('recovered')).pid, pid);
});

test('the filesystem keeps access denials, writes in order, and honors a new read-only policy', options, async t => {
  const { workspace, protectedRoot, immutable, policy } = await setup(t);
  const ctx = new Context();
  const Protected = protectedFileSystemClass(Local, { readPolicy: scope => policy(workspace, scope?.mode),
    cordisUrl: import.meta.resolve('@deepseek-ai/cordis'), fileSystemUrl: import.meta.resolve('@deepseek-ai/dsh-fs-local') });
  t.after(async () => { Protected.closeWorker(); await ctx.fiber.dispose(); });
  const fs = new Protected(ctx, { cwd: workspace, diffBasisMaxBytes: 65536 });
  const writable = join(workspace, 'writable'), privateFile = join(protectedRoot, 'private');
  const frozen = join(immutable, 'frozen'), alias = join(workspace, 'alias');
  const outside = join(protectedRoot, '..', 'outside');
  await Promise.all([writeFile(writable, '公共内容'), writeFile(privateFile, 'test-private'), writeFile(frozen, 'test-frozen')]);
  await symlink(privateFile, alias);
  const target = await fs.resolve(writable);
  assert.equal(await fs.readText(target), '公共内容');
  assert.deepEqual(await fs.readBytes(target), Uint8Array.from(Buffer.from('公共内容')));
  for (const path of [privateFile, alias]) await assert.rejects(async () => fs.readText(await fs.resolve(path)));
  for (const path of [outside, frozen]) await assert.rejects(async () => fs.writeText(await fs.resolve(path), 'rejected'));
  assert.equal(await readFile(frozen, 'utf8'), 'test-frozen');
  const { version } = await fs.stat(target);
  const expected = { kind: 'replaceIfVersion', version };
  const first = fs.writeText(target, 'first', expected);
  const second = assert.rejects(fs.writeText(target, 'second', expected), { code: 'FS_STALE_VERSION' });
  await Promise.all([first, second]);
  await assert.rejects(fs.writeText(target, 'read-only', undefined, undefined, { mode: 'read-only' }));
  assert.equal(await fs.readText(target), 'first');
});

test('an idle worker does not keep the filesystem host alive or survive its exit', options, async t => {
  const { workspace, policy } = await setup(t);
  const script = `
    import { protectedFileSystemClass } from ${JSON.stringify(hostProcess)};
    const provider = ${JSON.stringify(fakeProvider)};
    const Protected = protectedFileSystemClass(class {}, { readPolicy: () => (${JSON.stringify(policy(workspace))}),
      cordisUrl: provider, fileSystemUrl: provider });
    console.log((await new Protected().readText('status')).pid);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', text => { stdout += text; });
  child.stderr.setEncoding('utf8').on('data', text => { stderr += text; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr);
  assert.match(stdout, /^\d+\n$/);
  await gone(Number(stdout));
});
