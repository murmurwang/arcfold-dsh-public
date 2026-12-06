import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { bootstrapFixture } from './fixtures/tree-integration/bootstrap.mjs';
import { checkpointResult } from './fixtures/tree-learning/helpers.mjs';
import { buildLearningExample } from '../src/tree/learning-example.mjs';
import { reviewAnswerStream } from '../src/tree/answer-review.mjs';
import { answerReviewPrompt } from '../src/tree/answer-review-prompt.mjs';

const keep = { decision: 'keep', answer: 'Different output should be ignored for keep' };
const attribution = input => ({ actions: [{ action: 'continue', nodeId: input.scope.nodeIds[0] }], statusChanges: [] });
const enabled = { nativeModels: true, beforeInstall(config) { config.learningExamplesAndAnswerReview = true; } };
const lastAnswer = agent => agent.session.snapshotEvents().findLast(event => event.type === 'assistant/message')
  .data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n');

test('the native entry settles only reviewed text, uses the active model and stores checkpoint examples', async t => {
  let reviewInputs = [], replies = 0;
  const f = await bootstrapFixture(t, ({ role, input }) => {
    if (role === 'attribution') return attribution(input);
    if (role === 'learning') {
      const user = input.turns.flatMap(turn => turn.sources).find(source => source.text === '请先读实现，再给要点。');
      return user ? checkpointResult({ facts: [{ content: '先读实现，再给要点。', source: 'user_expressed',
        nodeId: input.scope.nodeId, sourceIds: [user.id] }] }) : checkpointResult();
    }
    if (role === 'answer_review') {
      reviewInputs.push(input);
      return input.items.length ? { decision: 'revise', answer: '已核对实现。要点是入口先检查配置。' } : keep;
    }
    replies++;
    return replies === 1 ? '第一版解释。' : '原始正文  ';
  }, enabled);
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

  const release = f.runtime.answerReview.suspendForReplay(agent.session.id);
  assert.equal((await f.turn(agent, '历史原话。')).status, 'settled');
  release();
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
  assert.match(answerReviewPrompt, /保留并完成这些具体工作/);
  assert.match(answerReviewPrompt, /没有违反就逐字原样输出初稿/);
  assert.match(answerReviewPrompt, /不得借条目减少、跳过、推迟或把本轮工作交还给用户/);
});
