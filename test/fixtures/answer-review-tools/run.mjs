import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { boot, PluginPackages, createRuntimeResolution, loadProfileDirectory, readProfilePatches } from '@deepseek-ai/dsh-app-boot';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { formatSessionMarkdown } from '@deepseek-ai/dsh-session-log-export';
import { sse } from '../tree-model/native.mjs';
import { mountChatGPTPlan } from '../../../src/desktop/chatgpt-plan-host.mjs';
import { chatGPTPlanProvider } from '../../../src/desktop/chatgpt-plan-adapter.mjs';
import { createChatGPTPlanSession } from '../../../src/desktop/chatgpt-plan-session.mjs';
import { checkpointResult, emptyVerification } from '../tree-learning/helpers.mjs';
import { inductionResult } from '../tree-model/contracts.mjs';
import { INDUCTION_PROTOCOL } from '../../../src/tree/induction-prompt.mjs';

const [root, preset, route] = process.argv.slice(2);
const subscription = route === 'subscription', mixed = route === 'mixed', inverse = route === 'inverse';
const withPlan = subscription || mixed || inverse, selected = 'gpt-6.1-sol', accountId = '00000000-0000-4000-8000-000000000001';
const planProvider = chatGPTPlanProvider(accountId), accessToken = randomBytes(24).toString('base64url');
const learnedFact = '合成验收规则：写文件后复查文件内容。';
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
    const onPlan = req.url === '/v1/responses';
    if (onPlan) {
      assert.equal(req.url, '/v1/responses');
      assert.equal(req.headers.authorization, 'Bearer ' + accessToken);
      assert.equal(body.model, selected);
      assert.equal(body.stream, true);
      assert.equal(body.store, false);
      assert.equal(Object.hasOwn(body, 'max_output_tokens'), false);
    }
    const messages = onPlan ? body.input.filter(item => typeof item.content === 'string')
      .map(item => ({ content: [{ type: 'text', text: item.content }] })) : body.messages;
    for (const message of messages) for (const block of message.content ?? []) {
      if (block.type !== 'text') continue;
      try {
        const value = JSON.parse(block.text);
        if (value.jobId && value.role) input = value;
      } catch { /* Ordinary conversation text. */ }
    }
    const role = input?.role ?? 'main';
    const tools = onPlan ? body.input.filter(item => item.type === 'additional_tools').flatMap(item => item.tools) : body.tools ?? [];
    seen.push({ role, ...(input?.nativeCompaction ? { isCompaction: true } : {}), tools: tools.map(tool => tool.name).sort(), ...(withPlan ? {
      transport: onPlan ? 'subscription' : 'api',
      continuedTool: onPlan ? body.input.some(item => item.type === 'function_call_output') : false,
      continuedReasoning: onPlan ? body.input.some(item => item.type === 'reasoning' && item.encrypted_content === 'encrypted-synthetic-thinking') : false,
      usedLearnedFact: messages.some(row => row.content.some(block => block.text?.includes(learnedFact))),
    } : {}) });
    const result = role === 'attribution' ? {
      actions: [{ action: 'continue', nodeId: input.scope.nodeIds[0] }], statusChanges: [],
    } : role === 'answer_review' ? { decision: 'pass' }
      : role === 'learning' ? checkpointResult({ facts: [{ content: learnedFact, source: 'user_expressed',
        nodeId: input.scope.nodeId, sourceIds: [input.turns[0].sources.find(source => source.role === 'user').id] }] })
      : role === 'verification' ? emptyVerification()
      : role === 'consolidation' ? input.outputProtocol === INDUCTION_PROTOCOL ? inductionResult(input)
        : { summary: { oneLine: '合成概况', status: '', outputs: [], decisions: [], next: '', pending: [] },
          broaden: [], retrospect: { understandings: [], methods: [] } }
      : installed && seen.filter(row => row.role === 'main').length === 1
        ? { tool: { name: 'write', args: { file_path: join(workspace, 'review.txt'), content: 'Synthetic file.' } } }
        : '已写入。';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (!onPlan) res.end(sse(body, result));
    else {
      const terminal = { id: 'resp_' + seen.length, model: selected, status: 'completed',
        usage: { input_tokens: 2000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 10 } };
      const output = result?.tool ? [
        { type: 'reasoning', id: 'rs_synthetic', summary: [], encrypted_content: 'encrypted-synthetic-thinking' },
        { type: 'function_call', id: 'fc_synthetic', name: result.tool.name, call_id: 'call_synthetic_write',
          arguments: JSON.stringify(result.tool.args) }] : [{ type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text: typeof result === 'string' ? result : JSON.stringify(result) }] }];
      const delta = output[0].type === 'message'
        ? [{ type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: output[0].content[0].text }] : [];
      const events = [{ type: 'response.created', response: terminal }, ...delta,
        { type: 'response.completed', response: { ...terminal, output } }];
      res.end(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
    }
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
if (!subscription) rows.push({ insert: [{ id: 'synthetic-loopback-provider', name: '@deepseek-ai/dsh-llm-deepseek-api-key',
  config: { apiKeyEnv: 'SYNTHETIC_TOOL_TEST_KEY', baseURL: `http://127.0.0.1:${server.address().port}/anthropic`, maxTokens: 4096 } }] });
if (installed) {
  if (withPlan) rows.push({ id: 'arcfold-tree-compaction', config: { component: 'compaction', retainTokens: 0 } });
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
let ctx, handle, laterHandle;
const routeSelection = subscription || inverse ? { provider: planProvider, model: selected, reasoningEffort: 'medium' }
  : { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' };
try {
  ctx = await boot('dsh', join(profileDir, 'cordis.yml'), readProfilePatches('dsh', profile, loaded), async owner => {
    owner.provide('profileContext', profile);
    await owner.plugin(PluginPackages, { resolution });
  }, pathToFileURL(profileDir + '/').href);
  await ctx.loader.await();
  assert.equal(Boolean(ctx.get('arcfoldTreeRuntime')), installed);
  assert.equal([...ctx.loader.entries()].find(row => row.options.id === 'preset-standard')?.disabled, installed);
  if (withPlan) {
    const current = { hostId: 'urn:uuid:' + accountId, active: accountId, accounts: { [accountId]: {
      clientId: 'oaiapp_synthetic', subject: 'test-user', sessionId: accountId, accessToken, expiresAt: Date.now() + 360000,
      scopes: ['resource.invoke', 'chatgpt.tokens.use.direct'],
    } } };
    const session = createChatGPTPlanSession({ vault: { transaction: action => action(current, async () => {}) }, oauth: {},
      fetcher: async (url, init) => {
        assert.equal(url, 'https://api.openai.com/v1/models');
        assert.equal(init.headers.Authorization, 'Bearer ' + accessToken);
        return Response.json({ models: [{ visibility: 'list', slug: selected, display_name: selected }] });
      } });
    const plan = mountChatGPTPlan(ctx, { session, fetcher: (url, init) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      return fetch('http://127.0.0.1:' + server.address().port + '/v1/responses', init);
    } });
    await ctx.loader.await();
    await plan.setChoices(inverse
      ? { main: false, background: 'api', apiProvider: 'deepseek-official', apiModel: 'deepseek-flash' }
      : { model: selected, main: false, background: 'plan' });
    assert.ok(ctx.llm.listProviders().some(row => row.id === planProvider));
  }
  handle = await ctx.agents.create({ sessionId: 'synthetic-tool-chat', meta: { cwd: workspace, agentPreset: preset },
    agentOptions: routeSelection,
    setup: async owner => { await ctx.agentPresets.mount(owner, preset); } });
  const { agent } = handle;
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: installed ? '更正：这类任务写完文件后复查文件内容。请写入合成测试文件。' : '回复一句话。' }] }));
  await agent.whenIdle();
  await ctx.get('arcfoldTreeRuntime')?.idle();
  const events = agent.session.snapshotEvents();
  if (withPlan) assert.ok(!formatSessionMarkdown(events).includes(accessToken));
  const headers = events.filter(event => event.type === 'request/header');
  const final = events.findLast(event => event.type === 'assistant/message')?.data.message.content.map(block => block.text).join('');
  const toolErrors = events.filter(event => event.type === 'tool/result').map(event => event.data.message.isError);
  const review = ctx.get('arcfoldTreeRuntime')?.repo.list('tree_jobs', job => job.role === 'answer_review').at(-1);
  let learned, learningError;
  if (withPlan) {
    const runtime = ctx.get('arcfoldTreeRuntime');
    const rootNode = runtime.repo.rootId();
    runtime.learning.enqueue(rootNode, 'node_leave');
    runtime.kick();
    await runtime.idle();
    const learning = runtime.repo.list('tree_jobs', job => job.role === 'learning').at(-1);
    learned = learning?.status;
    learningError = learning?.error;
    laterHandle = await ctx.agents.create({ sessionId: 'synthetic-tool-later', meta: { cwd: workspace, agentPreset: preset },
      agentOptions: routeSelection, setup: async owner => { await ctx.agentPresets.mount(owner, preset); } });
    laterHandle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '复查文件。' }] }));
    await laterHandle.agent.whenIdle();
    await runtime.idle();
  }
  if (withPlan) {
    const runtime = ctx.get('arcfoldTreeRuntime');
    assert.ok(await ctx.compaction.compactNow(laterHandle.agent, AbortSignal.timeout(10000), 'synthetic-plan-compaction'));
    await runtime.idle();
    assert.equal(runtime.repo.list('tree_jobs', job => job.trigger?.nativeCompaction).at(-1)?.status, 'committed');
  }
  if (installed) assert.equal(readFileSync(join(workspace, 'review.txt'), 'utf8'), 'Synthetic file.');
  console.log(JSON.stringify({ preset, headers: headers.map(event => event.data.header.tools.map(tool => tool.name).sort()),
    final, toolErrors, seen, learned, learningError, review: review?.validatedResult, draft: review?.input.review.draft }));
} finally {
  await laterHandle?.dispose();
  await handle?.dispose();
  await ctx?.fiber.dispose();
  function assertNoSecret(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const target = join(directory, entry.name);
      if (entry.isDirectory()) assertNoSecret(target);
      if (entry.isFile()) assert.equal(readFileSync(target).includes(accessToken), false, 'No token in the native event log or Arcfold evidence: ' + target);
    }
  }
  if (withPlan) for (const dir of [home, privateRoot]) assertNoSecret(dir);
  Socket.prototype.connect = connect;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
