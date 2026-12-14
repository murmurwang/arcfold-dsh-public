import test from 'node:test';
import assert from 'node:assert/strict';
import { confinedArgv, protectedBashClass } from '../src/tree/host-process.mjs';

test('only ordinary macOS shell commands can request user certificate evaluation', {
  skip: process.platform !== 'darwin',
}, async () => {
  const policy = { protectedRoots: ['/private/data'], runtimeRoot: '/private/runs', writeRoots: [] };
  const Shell = protectedBashClass(class {}, async () => policy);
  const shell = await new Shell().confine('true', {});
  const worker = confinedArgv({ policy, kind: 'main', argv: [process.execPath, 'worker'] });
  const exception = '(allow mach-lookup (global-name "com.apple.trustd.agent"))';
  assert.match(worker.argv[2], /\(deny process-info\* mach-task-name mach-lookup\)/);
  assert.doesNotMatch(worker.argv[2], /allow mach-lookup/);
  assert.deepEqual(shell.argv[2].split('\n').filter(line => line.includes('allow mach-lookup')), [exception]);
  assert.equal(shell.argv[2].replace(exception + '\n', ''), worker.argv[2]);
});
