import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { boot, PluginPackages, createRuntimeResolution, loadProfileDirectory, readProfilePatches } from '@deepseek-ai/dsh-app-boot';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { sse } from '../tree-model/native.mjs';

const [root, preset] = process.argv.slice(2);
const installed = preset === 'arcfold-main';
assert.ok(installed || preset === 'standard');
const home = join(root, 'home'), profileDir = join(home, 'profiles/web'), workspace = join(root, 'workspace');
const privateRoot = join(root, 'private'), runtimeRoot = join(root, 'runtime'), patchPath = join(profileDir, 'cordis.patch.yml');
for (const directory of [profileDir, workspace, privateRoot, runtimeRoot]) mkdirSync(directory, { recursive: true });
const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'];
if (installed) {
  bundles.push('@arcfold/dsh');
  const scope = join(profileDir, 'node_modules/@arcfold');
  mkdirSync(scope, { recursive: true });
  symlinkSync(fileURLToPath(new URL('../../..', import.meta.url)), join(scope, 'dsh'));
}
writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'synthetic-tool-profile', private: true, dsh: { profile: { bundles } } }));
writeFileSync(join(profileDir, 'cordis.yml'), '[]\n');
const seen = [];
const server = createServer(async (req, res) => {
  try {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = JSON.parse(Buffer.concat(parts).toString());
    let input;
    for (const message of body.messages) for (const block of message.content ?? []) {
      if (block.type !== 'text') continue;
      try {
        const value = JSON.parse(block.text);
        if (value.jobId && value.role) input = value;
      } catch { /* Ordinary conversation text. */ }
    }
    const role = input?.role ?? 'main';
    seen.push({ role, tools: (body.tools ?? []).map(tool => tool.name).sort() });
    const result = role === 'attribution' ? {
      actions: [{ action: 'continue', nodeId: input.scope.nodeIds[0] }], statusChanges: [],
    } : role === 'answer_review' ? { decision: 'pass' }
      : installed && seen.filter(row => row.role === 'main').length === 1
        ? { tool: { name: 'write', args: { file_path: join(workspace, 'review.txt'), content: 'Synthetic file.' } } }
        : '已写入。';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(sse(body, result));
  } catch (error) { res.destroy(error); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
// Use the production preset layers with the browser surface and remote providers disabled.
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
  const target = Array.isArray(args[0]) ? args[0][0] : args[0];
  assert.equal(target.host, '127.0.0.1', 'Only the test model server is reachable');
  assert.equal(Number(target.port), server.address().port);
  return connect.apply(this, args);
};
const rows = ['hmr', 'webserver', 'web-runtime', 'connection', 'llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai', 'session-title-llm',
  'plugin-package-inventory-deepseek', 'session-log-deepseek', 'deepseek-llm-api-extensions']
  .map(id => ({ id, disabled: true }));
rows.push({ insert: [{ id: 'synthetic-loopback-provider', name: '@deepseek-ai/dsh-llm-deepseek-api-key',
  config: { apiKeyEnv: 'SYNTHETIC_TOOL_TEST_KEY', baseURL: `http://127.0.0.1:${server.address().port}/anthropic`, maxTokens: 4096 } }] });
if (installed) {
  rows.push(...['arcfold-ui', 'arcfold-desktop-bootstrap', 'arcfold-metered-provider', 'arcfold-metered-budget',
    'arcfold-learning', 'arcfold-preparation'].map(id => ({ id, disabled: true })));
  rows.push({ id: 'arcfold-business', inject: [], config: { goalTreeV3: {
    enabled: true, adapter: 'dsh-native-v1', followConversationModel: true, learningExamplesAndAnswerReview: true,
    privateRoot, runtimeRoot, workspace, treeFilename: join(privateRoot, 'tree.sqlite'), userId: 'synthetic-tool-owner',
    accounting: { artifactDirectory: join(privateRoot, 'requests'), authorization: { authorizationRef: 'synthetic-loopback-only' } },
  } } });
}
writeFileSync(patchPath, JSON.stringify(rows));
const installAnchor = fileURLToPath(new URL('../../../node_modules/@deepseek-ai/dsh/package.json', import.meta.url));
const loaded = loadProfileDirectory('dsh', profileDir, installAnchor);
const resolution = await createRuntimeResolution({ installAnchor, profile: loaded, home });
const profile = { name: 'web', dir: profileDir, home, patchPath, installAnchor, startedBundles: bundles,
  cwd: workspace, overlays: [], telemetryDisabledEnv: '1' };
let ctx, handle;
try {
  ctx = await boot('dsh', join(profileDir, 'cordis.yml'), readProfilePatches('dsh', profile, loaded), async owner => {
    owner.provide('profileContext', profile);
    await owner.plugin(PluginPackages, { resolution });
  }, pathToFileURL(profileDir + '/').href);
  await ctx.loader.await();
  assert.equal(Boolean(ctx.get('arcfoldTreeRuntime')), installed);
  assert.equal([...ctx.loader.entries()].find(row => row.options.id === 'preset-standard')?.disabled, installed);
  handle = await ctx.agents.create({ sessionId: 'synthetic-tool-chat', meta: { cwd: workspace, agentPreset: preset },
    agentOptions: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' },
    setup: async owner => { await ctx.agentPresets.mount(owner, preset); } });
  const { agent } = handle;
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: installed ? '写入合成测试文件。' : '回复一句话。' }] }));
  await agent.whenIdle();
  await ctx.get('arcfoldTreeRuntime')?.idle();
  const events = agent.session.snapshotEvents();
  const headers = events.filter(event => event.type === 'request/header');
  const final = events.findLast(event => event.type === 'assistant/message')?.data.message.content.map(block => block.text).join('');
  const toolErrors = events.filter(event => event.type === 'tool/result').map(event => event.data.message.isError);
  const review = ctx.get('arcfoldTreeRuntime')?.repo.list('tree_jobs', job => job.role === 'answer_review').at(-1);
  if (installed) assert.equal(readFileSync(join(workspace, 'review.txt'), 'utf8'), 'Synthetic file.');
  console.log(JSON.stringify({ preset, headers: headers.map(event => event.data.header.tools.map(tool => tool.name).sort()),
    final, toolErrors, seen, review: review?.validatedResult, draft: review?.input.review.draft }));
} finally {
  await handle?.dispose();
  await ctx?.fiber.dispose();
  Socket.prototype.connect = connect;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
