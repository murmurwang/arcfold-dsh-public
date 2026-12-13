import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { bootstrapFixture } from './fixtures/tree-integration/bootstrap.mjs';
import { checkpointResult } from './fixtures/tree-learning/helpers.mjs';
import { buildLearningExample } from '../src/tree/learning-example.mjs';
import { reviewAnswerStream } from '../src/tree/answer-review.mjs';
import { answerReviewPrompt } from '../src/tree/answer-review-prompt.mjs';

const pass = { decision: 'pass' };
const attribution = input => ({ actions: [{ action: 'continue', nodeId: input.scope.nodeIds[0] }], statusChanges: [] });
const enabled = { nativeModels: true, beforeInstall(config) { config.learningExamplesAndAnswerReview = true; } };
const lastAnswer = agent => agent.session.snapshotEvents().findLast(event => event.type === 'assistant/message')
  .data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');

test('the native entry settles only reviewed text, uses the active model and stores checkpoint examples', async t => {
  const reviewInputs = [];
  let replies = 0;
  const f = await bootstrapFixture(t, ({ role, input, rewrite }) => {
    if (role === 'attribution') return attribution(input);
    if (role === 'learning') {
      const user = input.turns.flatMap(turn => turn.sources).find(source => source.text === '请先读实现，再给要点。');
      return user ? checkpointResult({ facts: [{ content: '先读实现，再给要点。', source: 'user_expressed',
        nodeId: input.scope.nodeId, sourceIds: [user.id] }] }) : checkpointResult();
    }
    if (role === 'answer_review') {
      reviewInputs.push(input);
      return input.items.length ? { decision: 'fail', violations: [{ itemId: input.items[0].id, quote: '原始正文',
        reason: '没有给出实现要点。' }] } : pass;
    }
    if (rewrite) return '已核对实现。要点是入口先检查配置。';
    replies++;
    return replies === 1 ? '第一版解释。' : '原始正文  ';
  }, { ...enabled, mainEffort: 'high' });
  const agent = await f.main('answer-review-integration');
  assert.equal((await f.turn(agent, '先解释一下。')).status, 'settled');
  assert.equal(lastAnswer(agent), '第一版解释。');
  assert.equal((await f.turn(agent, '请先读实现，再给要点。')).status, 'settled');
  assert.equal(lastAnswer(agent), '原始正文  ');
  const nodeId = f.repo.rootId();
  assert.ok(f.runtime.learning.requestCompaction(nodeId));
  await f.runtime.idle();
  const version = f.repo.list('tree_item_versions', row => row.content === '先读实现，再给要点。')[0];
  assert.equal(version?.learningExample?.text, '当时的情况：\n较早原话前一轮的助手回答（原文）：\n第一版解释。\n\n作者较早原话（原文）：\n请先读实现，再给要点。');
  assert.equal((await f.turn(agent, '继续。')).status, 'settled');
  assert.equal(lastAnswer(agent), '已核对实现。要点是入口先检查配置。');
  assert.equal(reviewInputs.at(-1).items.find(row => row.id === version.itemId)?.example, version.learningExample.text);
  assert.equal(reviewInputs.at(-1).conversation.at(-1).text, '继续。');
  assert.equal(agent.session.snapshotEvents().filter(event => event.type === 'assistant/message').length, 3);
  const reviewCalls = f.requests.filter(row => row.role === 'answer_review');
  assert.equal(reviewCalls.length, 3);
  assert.ok(reviewCalls.every(row => row.body.model === 'deepseek-flash' && !row.body.tools?.length));
  assert.ok(f.repo.list('tree_jobs', job => job.role === 'answer_review').every(job => job.status === 'committed' && job.invocationIds.length === 1));

  const draftCall = f.requests.filter(row => row.role === 'main' && !row.rewrite).at(-1);
  const rewriteCall = f.requests.find(row => row.rewrite);
  assert.equal(rewriteCall.body.model, draftCall.body.model);
  assert.equal(draftCall.body.output_config.effort, 'high');
  assert.equal(rewriteCall.body.output_config.effort, 'low');
  assert.deepEqual(rewriteCall.rewrite, { draft: '原始正文  ',
    violations: [{ itemId: version.itemId, quote: '原始正文', reason: '没有给出实现要点。' }] });
  assert.deepEqual(rewriteCall.body.tools, draftCall.body.tools);
  const reviewJob = f.repo.list('tree_jobs', row => row.role === 'answer_review').at(-1);
  assert.equal(reviewJob.input.review.draft, '原始正文  ');
  assert.deepEqual(reviewJob.validatedResult.violations, rewriteCall.rewrite.violations);
  assert.equal(reviewJob.rewrite.status, 'completed');

  const release = f.runtime.answerReview.suspendForReplay(agent.session.id);
  assert.equal((await f.turn(agent, '历史原话。')).status, 'settled');
  release();
  const history = JSON.stringify(f.requests.filter(row => row.role === 'main').at(-1).body.messages);
  assert.match(history, /已核对实现。要点是入口先检查配置。/);
  assert.equal(history.match(/原始正文/g)?.length, 1, 'only the earlier unchanged answer survives');
  assert.doesNotMatch(history, /没有给出实现要点。/);
  assert.equal(lastAnswer(agent), '原始正文  ');
  assert.equal(f.requests.filter(row => row.role === 'answer_review').length, 3);
  const actor = { kind: 'user', id: f.repo.userId };
  await f.runtime.answerReview.saveSettings({ enabled: false, model: null, expectedRevision: 0, requestId: 'synthetic-settings' },
    { actor, signal: new AbortController().signal });
  assert.equal((await f.turn(agent, '关闭后。')).status, 'settled');
  assert.equal(lastAnswer(agent), '原始正文  ');
  assert.equal(f.requests.filter(row => row.role === 'answer_review').length, 3);

  const alternate = { provider: 'synthetic-other', model: 'synthetic-other-model', reasoningEffort: null };
  f.runtime.answerReview.catalog = async () => [{ ...alternate, label: 'Synthetic alternate', efforts: [null] }];
  await f.runtime.ui.dispatch('answerReview.save', { enabled: true, model: alternate, expectedRevision: 1, requestId: 'synthetic-model-change' },
    { actor, signal: new AbortController().signal });
  assert.deepEqual(f.repo.answerReviewSettings(), { enabled: true, model: alternate, revision: 2 });
  assert.equal((await f.turn(agent, '只换对照模型。')).status, 'settled');
  assert.equal(f.requests.filter(row => row.role === 'main').at(-1).body.model, 'deepseek-flash');
  const job = f.repo.list('tree_jobs', row => row.role === 'answer_review' && row.modelConfig.model === alternate.model)[0];
  assert.equal(job?.status, 'committed');
});

test('a metered rewrite has its own settled request identity', {
  skip: !process.env.ARCFOLD_TREE_ENCODING_PYTHON && 'Requires the bundled offline tokenizer',
}, async t => {
  const f = await bootstrapFixture(t, ({ role, input, rewrite }) => {
    if (role === 'attribution') return attribution(input);
    if (role === 'learning') {
      const user = input.turns.flatMap(turn => turn.sources).find(source => source.text === '回答请给出约定的标题。');
      return user ? checkpointResult({ facts: [{ content: '回答请给出约定的标题。', source: 'user_expressed',
        nodeId: input.scope.nodeId, sourceIds: [user.id] }] }) : checkpointResult();
    }
    if (role === 'answer_review') return input.items.length ? { decision: 'fail', violations: [{
      itemId: input.items[0].id, quote: '正文。', reason: '缺少标题。',
    }] } : pass;
    return rewrite ? '约定的标题\n正文。' : '正文。';
  }, { ...enabled, nativeModels: false });
  const agent = await f.main('metered-answer-rewrite');
  assert.equal((await f.turn(agent, '回答请给出约定的标题。')).status, 'settled');
  assert.ok(f.runtime.learning.requestCompaction(f.repo.rootId()));
  await f.runtime.idle();
  assert.equal((await f.turn(agent, '请给结果。')).status, 'settled');
  assert.equal(lastAnswer(agent), '约定的标题\n正文。');
  const review = f.repo.list('tree_jobs', row => row.role === 'answer_review').at(-1);
  const main = f.repo.get('tree_jobs', review.trigger.parentJobId);
  const draft = f.repo.get('tree_invocations', main.invocationIds.at(-1));
  assert.equal(review.rewrite.status, 'completed');
  assert.notEqual(review.rewrite.requestId, draft.ledgerRequestId);
  assert.equal(f.runtime.owner.ledgerLookup(review.rewrite.requestId).status, 'settled');
  assert.equal(f.requests.filter(row => row.rewrite).length, 1);
});

test('invalid review falls back once and the text stream waits for any approved revision', async t => {
  const f = await bootstrapFixture(t, ({ role, input }) => {
    if (role === 'attribution') return attribution(input);
    return role === 'answer_review' ? { decision: 'revise', answer: 'Must not use this with no applicable items.' } : '已交付原始分析。';
  }, enabled);
  const agent = await f.main('answer-review-fallback');
  assert.equal((await f.turn(agent, '请给分析。')).status, 'settled');
  assert.equal(lastAnswer(agent), '已交付原始分析。');
  assert.equal(f.requests.filter(row => row.role === 'answer_review').length, 1);
  assert.equal(f.repo.list('tree_jobs', row => row.role === 'answer_review')[0].status, 'invalid_output');

  const draft = '保留实现要点', chunks = [
    { type: 'block-start', blockType: 'text', index: 0 },
    { type: 'text-delta', index: 0, text: draft },
    { type: 'block-end', index: 0, block: { type: 'text', text: draft } },
    { type: 'finish', reason: { kind: 'stop' }, replayState: { opaque: true } },
  ];
  const revised = await Array.fromAsync(reviewAnswerStream(chunks, async text => {
    assert.equal(text, draft);
    await delay(1);
    return draft + '并纠正违规';
  }));
  assert.equal(revised[2].block.text, '保留实现要点并纠正违规');
  assert.equal(revised.at(-1).replayState, undefined);
  const tool = [{ type: 'block-start', blockType: 'tool-call', index: 0 }, { type: 'finish', reason: { kind: 'tool-calls' } }];
  assert.deepEqual(await Array.fromAsync(reviewAnswerStream(tool, () => assert.fail('Tool step must not request review'))), tool);
});

test('invalid citations, provider failure and rewrite timeout deliver the unchanged draft', async t => {
  let outcome = 'unknown-id';
  const draft = '已写入。尚缺一句说明。';
  const f = await bootstrapFixture(t, async ({ role, input, rewrite }) => {
    if (role === 'attribution') return attribution(input);
    if (role === 'learning') {
      const user = input.turns.flatMap(turn => turn.sources).find(source => source.text === '每次交付请写一句说明。');
      return user ? checkpointResult({ facts: [{ content: '每次交付请写一句说明。', source: 'user_expressed',
        nodeId: input.scope.nodeId, sourceIds: [user.id] }] }) : checkpointResult();
    }
    if (role === 'answer_review') {
      if (!input.items.length) return pass;
      return { decision: 'fail', violations: [{
        itemId: outcome === 'unknown-id' ? 'unknown' : input.items[0].id,
        quote: outcome === 'unknown-quote' ? '初稿没有这句' : '尚缺一句说明。',
        reason: '没有给出说明。',
      }] };
    }
    if (!rewrite) return draft;
    if (outcome === 'timeout') await delay(1000);
    else return { httpError: { status: 400, body: { error: { message: 'synthetic rewrite failure' } } } };
    return '超时后才生成的回复。';
  }, enabled);
  const agent = await f.main('answer-review-rewrite-fallback');
  assert.equal((await f.turn(agent, '每次交付请写一句说明。')).status, 'settled');
  assert.ok(f.runtime.learning.requestCompaction(f.repo.rootId()));
  await f.runtime.idle();

  const originalTimeout = AbortSignal.timeout;
  let reviewDeadlines = 0;
  const timeout = t.mock.method(AbortSignal, 'timeout', ms =>
    originalTimeout(outcome === 'timeout' && ms === 60_000 && ++reviewDeadlines === 2 ? 500 : ms));
  try {
    for (const kind of ['unknown-id', 'unknown-quote', 'provider-error', 'timeout']) {
      outcome = kind;
      assert.equal((await f.turn(agent, kind)).status, 'settled');
      assert.equal(lastAnswer(agent), draft);
      const job = f.repo.list('tree_jobs', row => row.role === 'answer_review').at(-1);
      if (kind.startsWith('unknown')) {
        assert.equal(job.status, 'invalid_output');
        assert.equal(job.rewrite, undefined);
      } else {
        assert.equal(job.status, 'committed');
        assert.equal(job.rewrite.status, 'fallback');
        if (kind === 'timeout') assert.equal(job.rewrite.code, 'ANSWER_REWRITE_TIMEOUT');
      }
    }
  } finally { timeout.mock.restore(); }
  assert.equal(f.requests.filter(row => row.rewrite).length, 2);
});

test('uses original wording, marks a missing first response and quotes only selected long portions', () => {
  const userRef = { seq: 5 }, assistantRef = { seq: 3 };
  const user = { text: '这次先看实现。' };
  const first = { userId: 'first', userRef, firstTurn: true, assistantRef: null };
  assert.match(buildLearningExample([first], ['first'], null, () => user).text, /这是对话第一轮，前面没有助手回答。/);
  const long = { text: '实现要点' + '甲'.repeat(1501) + '正确结尾' };
  const candidate = { userId: 'later', userRef, assistantRef };
  const resolve = ref => ref === userRef ? user : long;
  assert.deepEqual(buildLearningExample([candidate], ['later'], { sourceId: 'later', excerpts: ['实现要点', '正确结尾'] }, resolve),
    { text: '当时的情况：\n较早原话前一轮的助手回答（原文节选）：\n实现要点\n\n〔中间略〕\n\n正确结尾\n\n作者较早原话（原文）：\n这次先看实现。', truncated: true, userRef, assistantRef });
  assert.equal(buildLearningExample([candidate], ['later'], { sourceId: 'later', excerpts: ['编造'] }, resolve).unavailable, 'invalid-excerpt');
  assert.match(answerReviewPrompt, /只判断适用条目的要求/);
  assert.match(answerReviewPrompt, /没有违反时返回 {"decision":"pass"}/);
  assert.doesNotMatch(answerReviewPrompt, /只陈述已经执行的动作/);
});

test('stock standard and installed arcfold-main expose tools in both the native header and model request', t => {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'answer-review-tools-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const run = (preset, route = 'api') => {
    const root = join(parent, preset + '-' + route);
    const result = spawnSync(process.execPath, ['--expose-internals',
      fileURLToPath(new URL('./fixtures/answer-review-tools/run.mjs', import.meta.url)), root, preset, route], {
      cwd: parent, timeout: 30_000, encoding: 'utf8',
      env: { PATH: process.env.PATH, DSH_HOME: join(root, 'home'), DSH_TELEMETRY_DISABLED: '1', ...(route === 'subscription' ? {} : { SYNTHETIC_TOOL_TEST_KEY: 'loopback-only' }) },
    });
    assert.equal(result.status, 0, result.stderr || String(result.error));
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  };
  const stock = run('standard');
  const stockTools = [
    'ask_user_question', 'bash', 'create_goal', 'edit', 'get_goal', 'glob', 'grep', 'interrupt_agent', 'job_kill',
    'job_list', 'job_output', 'list_agents', 'list_subagent_models', 'plugin_manager', 'present', 'read', 'read_image',
    'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view', 'send_message', 'skill', 'subagent',
    'subagent_fork', 'todo_write', 'update_goal', 'web_fetch', 'workflow', 'working_directory', 'write',
  ];
  assert.deepEqual(stock.headers, [stockTools]);
  assert.deepEqual(stock.seen, [{ role: 'main', tools: stockTools }]);

  const installed = run('arcfold-main');
  const requests = installed.seen.filter(row => row.role === 'main');
  assert.equal(requests.length, 2, 'the main turn writes the file and then answers');
  assert.equal(installed.headers.length, 1);
  for (const request of requests) assert.deepEqual(request.tools, installed.headers[0]);
  for (const tool of ['bash', 'read', 'write', 'edit', 'glob', 'grep'])
    assert.ok(installed.headers[0].includes(tool), `arcfold-main is missing ${tool}`);
  assert.deepEqual(installed.seen.filter(row => row.role === 'answer_review'), [{ role: 'answer_review', tools: [] }]);
  assert.deepEqual(installed.toolErrors, [false]);
  assert.deepEqual(installed.review, pass);
  assert.equal(installed.final, installed.draft);
  assert.equal(installed.final, '已写入。');
  t.diagnostic(JSON.stringify({ stockTools: stock.headers[0], installedTools: installed.headers[0] }));

  for (const route of ['subscription', 'mixed', 'inverse']) {
    const sample = run('arcfold-main', route);
    assert.equal(sample.learned, 'committed', JSON.stringify(sample.learningError));
    const main = sample.seen.filter(row => row.role === 'main');
    assert.equal(main.length, 3);
    assert.deepEqual(sample.headers, installed.headers);
    assert.ok(main.every(row => JSON.stringify(row.tools) === JSON.stringify(sample.headers[0])));
    if (route !== 'mixed') {
      assert.equal(main[1].continuedTool, true);
      assert.equal(main[1].continuedReasoning, true);
    }
    assert.equal(main[2].usedLearnedFact, true);
    assert.deepEqual(sample.toolErrors, [false]);
    assert.equal(sample.final, installed.final);
    for (const row of sample.seen) {
      const background = ['learning', 'answer_review', 'verification', 'consolidation'].includes(row.role) && !row.isCompaction;
      const expected = route === 'subscription' || background === (route === 'mixed') ? 'subscription' : 'api';
      assert.equal(row.transport, expected, row.role);
    }
    assert.ok(sample.seen.some(row => row.role === 'learning'));
    assert.equal(sample.seen.filter(row => row.isCompaction).length, 1);
  }
});
