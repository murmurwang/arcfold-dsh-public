import test from 'node:test';
import assert from 'node:assert/strict';
import { InductionService, budgetInduction, lowestCommonGoal } from '../src/tree/induction.mjs';
import { INDUCTION_PROTOCOL } from '../src/tree/induction-prompt.mjs';
import { REFLECTION_PROTOCOL } from '../src/tree/reflection-prompt.mjs';
import { ItemService } from '../src/tree/items.mjs';
import { modelView } from '../src/tree/model-view.mjs';
import { compilePrompt, validateOutput } from '../src/tree/prompts.mjs';
import { count, digest } from '../src/tree/contracts.mjs';
import { checkpointResult, learningFixture } from './fixtures/tree-learning/helpers.mjs';
import { method } from './fixtures/tree-domain/helpers.mjs';
import { integratedFixture } from './fixtures/tree-integration/native.mjs';
import { inductionResult, minimal, envelope } from './fixtures/tree-model/contracts.mjs';

function fixture(t) {
  const f = learningFixture(t);
  const induction = new InductionService({ repository: f.repo, contextBuilder: f.builder, jobs: f.jobs,
    modelConfig: f.config, learning: f.checkpoints });
  const items = new ItemService({ repository: f.repo, resolveSource: f.resolveSource, context: () => f.context });
  async function learn(nodeId, text = '合成学习的原始用户消息') {
    const turn = await f.turn(nodeId, text);
    assert.equal(f.complete(f.learning.enqueue(turn.id, nodeId), checkpointResult()).status, 'committed');
    return turn;
  }
  function claim(nodeId, content, { refs = [f.ref], kind = 'understanding', protectedItem = false, source = 'user_expressed' } = {}) {
    if (protectedItem) f.asUser(); else f.asModel('learning', [nodeId]);
    const partition = kind === 'understanding' ? 'understandings' : 'facts';
    return items.commitProposal(f.cmd({ nodeId, [partition]: [{ content, source, sourceRefs: refs }] }))
      .result[partition].itemIds[0];
  }
  function legacyMethod(nodeId, action, hooks = []) {
    f.asModel('learning', [nodeId]);
    const old = method([f.ref]);
    return items.commitLegacyProposal(f.cmd({ nodeId, understandings: [], methods: [{ ...old, short: { ...old.short, action }, hooks }], supplements: [] })).result.methods.itemIds[0];
  }
  const plan = (nodeId, reason = null) => induction.plan(f.repo.get('tree_nodes', nodeId), reason);
  function receive(job, output) {
    f.jobs.prepare(job.id);
    f.jobs.submit(job.id);
    f.jobs.receive(job.id, { message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(output) }] },
      nativeLogRef: 'synthetic-induction#1', eventsHash: digest(output) });
    return f.jobs.validate(job.id);
  }
  function commit(job, output = inductionResult(job.input)) {
    assert.equal(receive(job, output).status, 'validated');
    return f.jobs.commit(job.id, (result, context) => induction.applyResult(result, context));
  }
  return { ...f, induction, items, learn, claim, legacyMethod, plan, receive, commit };
}

const inference = (nodeId, overrides = {}) => ({ action: 'create', targetId: null, targetVersion: null,
  subject: '后台任务的取舍', kind: 'choice', content: '可能偏好外部执行。', question: '是否只为便于介入？',
  distinguish: '两个方案都能接管时的选择', reason: '观察实际选择', scopeReason: '多个功能共同的取舍',
  nodeId, itemIds: [], evidenceIds: [], ...overrides });

test('modeling retains concrete terms; later ordinary choices revise and retire the parent inference', async t => {
  const f = fixture(t), parent = f.seedGoal('产品'), a = f.seedGoal('计划', parent), b = f.seedGoal('后台', parent);
  const first = await f.learn(a, '我选外部文件。');
  const concrete = f.claim(a, '计划用 Markdown。', { refs: first.userSourceRefs });
  const run = (node, make) => {
    const job = f.induction.enqueue(f.plan(node, 'node_leave'));
    const evidenceIds = job.input.modeling.evidence.filter(e => e.role === 'user' && e.type === 'new').map(e => e.id);
    return f.commit(job, inductionResult(job.input, { models: make(evidenceIds, job) })).resultRef;
  };
  const result = run(a, () => [inference(parent, { itemIds: [concrete] }), inference(b, { itemIds: [concrete] })]);
  assert.deepEqual(result.rejected.map(x => x.code), ['OUT_OF_SCOPE']);
  const targetId = result.models[0].itemId;
  assert.equal(f.items.item(concrete).lifecycle, 'active');
  assert.ok(f.builder.build([b], 'main').itemVersions.some(i => i.itemId === targetId));
  assert.doesNotMatch(JSON.stringify(f.builder.build([b], 'main')), /两个方案都能接管/);
  await f.learn(b, '内置面板也可以，我在意的是接管能力。');
  const changed = run(b, (evidenceIds, job) => {
    assert.equal(modelView(job.input).understandings.find(i => i.id === targetId).model.question, '是否只为便于介入？');
    return [inference(parent, { targetId, targetVersion: 1, action: 'revise', content: '重视能否介入。',
      evidenceIds, question: null, distinguish: null })];
  });
  assert.deepEqual(changed.rejected, []);
  assert.equal(f.items.item(targetId).activeVersion, 2);
  assert.equal(f.items.version(targetId, 2).model.question, null);
  await f.learn(a, '之前的推断不成立。');
  const removed = run(a, evidenceIds => [inference(parent, { targetId, targetVersion: 2, action: 'withdraw', content: null, evidenceIds })]);
  assert.deepEqual(removed.rejected, []);
  assert.equal(f.items.item(targetId).lifecycle, 'withdrawn');
  assert.equal(f.items.item(concrete).lifecycle, 'active');
  assert.ok(!f.builder.build([b], 'main').itemVersions.some(i => i.itemId === targetId));
});

test('standalone questions remain backstage; invented evidence cannot create a model', async t => {
  const f = fixture(t), own = f.seedGoal('演示');
  await f.learn(own, '我选第二个。');
  const job = f.induction.enqueue(f.plan(own, 'node_leave'));
  const evidenceIds = job.input.modeling.evidence.filter(e => e.role === 'user').map(e => e.id);
  const result = f.commit(job, inductionResult(job.input, { models: [
    inference(own, { action: 'question', content: null, evidenceIds }), inference(own, { evidenceIds: ['invented'] }),
  ] })).resultRef;
  assert.deepEqual(result.rejected.map(x => x.code), ['MODEL_EVIDENCE']);
  assert.equal(f.builder.node(own).modelQuestions.length, 1);
  assert.doesNotMatch(JSON.stringify(f.builder.build([own], 'main')), /两个方案都能接管/);
});

test('bounded windows resume at the first unread message without another departure', async t => {
  const f = fixture(t), goal = f.seedGoal('批次');
  for (let i = 0; i < 6; i++) await f.learn(goal, String(i) + '甲'.repeat(2100));
  const reads = [];
  let plan = f.plan(goal, 'node_leave');
  for (let n = 0; n < 5 && plan; n++) {
    const job = f.induction.enqueue(plan);
    for (const e of job.input.modeling.evidence) if (e.type === 'new' && e.role === 'user') reads.push(e.text[0]);
    assert.equal(f.commit(job).status, 'committed');
    if (!n) assert.ok(f.builder.node(goal).modelCursor.offset !== null);
    plan = f.plan(goal);
  }
  assert.equal(plan, null);
  assert.deepEqual(reads, [...'012345']);
});

test('a changed dependency suspends inheritance and stale review requests do not bind newer versions', async t => {
  const f = fixture(t), own = f.seedGoal('依赖');
  const turn = await f.learn(own, '保留可编辑版本。');
  const id = f.claim(own, '保留文本', { refs: turn.userSourceRefs });
  const job = f.induction.enqueue(f.plan(own, 'node_leave'));
  const [{ itemId }] = f.commit(job, inductionResult(job.input, { models: [inference(own, { itemIds: [id] })] })).resultRef.models;
  f.asUser(); f.items.withdraw(f.cmd({ itemId: id, version: 1, reason: '不适用' }, f.expected('tree_items', id)));
  assert.equal(f.builder.readableItem([own], itemId), null);
  const node = f.builder.node(own);
  f.repo.transaction(() => f.repo.save('tree_nodes', { ...node, modelReviews: [{ itemId, version: 99, refs: turn.userSourceRefs }] }, node.revision));
  const review = f.induction.enqueue(f.plan(own));
  assert.deepEqual(review.input.modeling.reviewIds, []);
  assert.ok(review.input.understandings.find(i => i.id === itemId).suspended);
  assert.equal(f.commit(review).status, 'committed');
  assert.equal(f.plan(own), null);
});

const principle = (sourceIds, content = '他需要先核对已有资料，才能判断写作范围。') =>
  ({ sourceIds, content, reason: '这些要求都来自写作范围取决于已有资料。' });
const judgment = (itemId, inducible) => ({ itemId, inducible,
  reason: inducible ? '当时的要求能从该理由推出。' : '背后的理由推不出这个具体安排。' });

const scopeDecision = (itemId, promote = false, content = null) =>
  ({ itemId, promote, content, reason: promote ? '上一层下面的其他事情也需要。' : '只用于当前事情。' });

test('completion promotes a rewritten understanding atomically, persists a keep reason and diagnoses an omitted item', async t => {
  const f = fixture(t), parent = f.seedGoal('撰写申请材料'), child = f.seedGoal('写项目文章', parent), sibling = f.seedGoal('写个人文章', parent);
  const { userSourceRefs } = await f.learn(child);
  const original = '这篇项目文章开头要交代背景，但已有导语时不重复。';
  const revised = '申请文章开头要交代背景，但已有导语时不重复。';
  const moved = f.claim(child, original, { refs: userSourceRefs });
  const kept = f.claim(child, '只在这篇项目文章里用案例甲。');
  const omitted = f.claim(child, '项目文章里的术语用原拼写。');
  const parentOnly = f.claim(parent, '此条挂在申请材料本身。');
  f.asUser(); f.tree.setStatus(f.cmd({ nodeId: child, status: 'completed', sourceRefs: [] }, f.expected('tree_nodes', child)));
  const job = f.induction.enqueue(f.plan(child, 'node_complete'));
  const check = modelView(job.input).scopeCheck;
  assert.equal(check.nodeId, child);
  assert.equal(check.parentId, parent);
  assert.deepEqual(new Set(check.itemIds), new Set([moved, kept, omitted]));
  assert.ok(!check.itemIds.includes(parentOnly));
  const { scope: ignored, ...withoutScope } = inductionResult(job.input);
  assert.deepEqual(validateOutput('consolidation', withoutScope, job.input).scope, []);
  const output = [scopeDecision(moved, true, revised), scopeDecision(kept)];
  const result = f.commit(job, inductionResult(job.input, { scope: output })).resultRef;
  assert.deepEqual(result.scope, [{ ...output[0], nodeId: parent }, { ...output[1], nodeId: child }]);
  assert.deepEqual(result.rejected.map(({ code, jobId, itemId }) => ({ code, jobId, itemId })),
    [{ code: 'INDUCTION_SCOPE_MISSING', jobId: job.id, itemId: omitted }]);
  const item = f.items.item(moved);
  assert.equal(item.nodeId, parent);
  assert.equal(item.activeVersion, 2);
  assert.equal(item.validation, 'unverified');
  assert.deepEqual(item.originChain, [child, parent]);
  assert.deepEqual(item.scopePromotion, { fromNodeId: child, toNodeId: parent });
  assert.equal(item.promotionReason, output[0].reason);
  assert.equal(f.items.version(moved, 1).content, original);
  assert.equal(f.items.version(moved, 2).content, revised);
  assert.deepEqual(f.items.version(moved, 2).sourceRefs, userSourceRefs);
  assert.equal(f.items.item(kept).nodeId, child);
  assert.equal(f.items.item(omitted).nodeId, child);
  for (const nodeId of [parent, sibling]) {
    const input = f.builder.build([nodeId], 'main');
    assert.ok(input.itemVersions.some(row => row.itemId === moved && row.version === 2));
    assert.ok(input.segments.find(segment => segment.nodeId === parent).text.includes(revised));
    assert.ok(!input.itemVersions.some(row => row.itemId === kept || row.itemId === omitted));
  }
});

test('a departure promotion rejects non-parent destinations, user-protected items and unknown sources', async t => {
  const f = fixture(t), root = f.repo.rootId(), parent = f.seedGoal('合成上级'), child = f.seedGoal('合成子事', parent);
  await f.learn(child);
  const eligible = f.claim(child, '可移动的理解。');
  const protectedItem = f.claim(child, '用户写的理解。', { protectedItem: true });
  const unknown = f.claim(child, '来源不明的理解。', { source: 'unknown' });
  const job = f.induction.enqueue(f.plan(child, 'node_leave'));
  const output = [scopeDecision(eligible, true), scopeDecision(protectedItem, true), scopeDecision(unknown, true)];
  assert.deepEqual(job.input.scopeCheck.itemIds, [eligible]);
  const augmented = inductionResult(job.input, { scope: [{ ...output[0], toNodeId: root }] });
  assert.throws(() => validateOutput('consolidation', augmented, job.input), { code: 'INVALID_OUTPUT' });
  const validated = f.receive(job, inductionResult(job.input, { scope: output }));
  assert.equal(validated.status, 'validated');
  const items = new ItemService({ repository: f.repo, resolveSource: f.resolveSource, context: () => ({
    actor: { kind: 'model', id: job.id, role: 'consolidation' }, nodeIds: job.input.allowedIds.nodeIds, scopePromotionJob: job.id,
  }) });
  assert.throws(() => items.review(f.cmd({ itemId: eligible, version: 1, operation: 'promote', toNodeId: root,
    windowId: job.id, reason: output[0].reason, exposureId: null, sourceRefs: [f.ref], opportunityRefs: [] }, f.expected('tree_items', eligible))),
  { code: 'INDUCTION_SCOPE_AUTHORITY' });
  const { resultRef } = f.jobs.commit(job.id, (result, context) => f.induction.applyResult(result, context));
  assert.deepEqual(resultRef.rejected.map(row => row.code), ['INDUCTION_SCOPE_ITEM', 'INDUCTION_SCOPE_ITEM']);
  assert.deepEqual(resultRef.scope, [{ ...output[0], nodeId: parent }]);
  assert.equal(f.items.item(eligible).activeVersion, 1, 'a pure move does not rewrite the original');
  for (const id of [protectedItem, unknown]) assert.equal(f.items.item(id).nodeId, child);
});

test('a method moves unchanged with its active and manually disabled hooks, while scope rewrites cannot change a method', async t => {
  const f = fixture(t), parent = f.seedGoal('上级'), child = f.seedGoal('当前事', parent);
  await f.learn(child);
  const hooks = [{ moment: 'user_message', conditions: [], action: 'add_context', message: '核对资料' },
    { moment: 'turn_end', conditions: [], action: 'remind_user', message: '列出结果' }];
  const id = f.legacyMethod(child, '先核对已有资料', hooks);
  const wrong = f.legacyMethod(child, '用当前方法核对', []);
  const original = f.items.version(id, 1);
  const disabled = f.repo.list('tree_hooks', row => row.methodId === id).find(row => row.moment === 'turn_end');
  f.repo.transaction(() => f.repo.save('tree_hooks', { ...disabled, enabled: false, manuallyDisabled: true }, disabled.revision));
  const job = f.induction.enqueue(f.plan(child, 'node_leave'));
  const result = f.commit(job, inductionResult(job.input, { scope: [scopeDecision(id, true), scopeDecision(wrong, true, '不能改')] })).resultRef;
  assert.equal(result.rejected[0].code, 'INDUCTION_SCOPE_REWRITE');
  assert.equal(f.items.item(wrong).nodeId, child);
  assert.equal(f.items.item(id).nodeId, parent);
  assert.equal(f.items.item(id).activeVersion, 1);
  assert.deepEqual(f.items.version(id, 1), original);
  assert.deepEqual(f.repo.list('tree_hooks', row => row.methodId === id).map(row => [row.scopeNodeId, row.enabled]).sort((a, b) => Number(a[1]) - Number(b[1])),
    [[parent, false], [parent, true]]);
});

test('successful merge and principle source items are not promoted again in the same job', async t => {
  const f = fixture(t), parent = f.seedGoal('上级'), child = f.seedGoal('当前事', parent);
  await f.learn(child);
  const [keep, duplicate, first, second] = ['重复安排', '同一重复安排', '条目甲', '条目乙'].map(content => f.claim(child, content));
  const job = f.induction.enqueue(f.plan(child, 'node_leave'));
  const result = f.commit(job, inductionResult(job.input, {
    judgments: [judgment(keep, false), judgment(duplicate, false), judgment(first, true), judgment(second, true)],
    merges: [{ keepId: keep, mergeIds: [duplicate], reason: '同义。' }],
    principles: [principle([first, second])],
    scope: [keep, duplicate, first, second].map(id => scopeDecision(id, true)),
  })).resultRef;
  assert.equal(result.merges.length, 1);
  assert.equal(result.principles.length, 1);
  assert.deepEqual(result.scope, []);
  assert.deepEqual(result.rejected, []);
  assert.equal(f.items.item(keep).nodeId, child);
  assert.equal(f.items.item(duplicate).lifecycle, 'withdrawn');
  assert.equal(f.items.item(first).lifecycle, 'subsumed');
  assert.equal(f.items.item(second).lifecycle, 'subsumed');
});

test('a failure saving the move cannot leave a rewritten version behind', async t => {
  const f = fixture(t), child = f.seedGoal('当前事', f.seedGoal('上级'));
  await f.learn(child);
  const id = f.claim(child, '旧内容。');
  const job = f.induction.enqueue(f.plan(child, 'node_leave'));
  const save = f.repo.save.bind(f.repo);
  f.repo.save = (kind, row, ...args) => {
    if (kind === 'tree_items' && row.id === id && row.activeVersion === 2) {
      assert.equal(f.items.version(id, 2).content, '新内容。');
      throw Object.assign(new Error('Injected move failure'), { code: 'SYNTHETIC_FAILURE' });
    }
    return save(kind, row, ...args);
  };
  const { resultRef } = f.commit(job, inductionResult(job.input, { scope: [scopeDecision(id, true, '新内容。')] }));
  assert.equal(resultRef.rejected[0].code, 'SYNTHETIC_FAILURE');
  assert.equal(f.items.item(id).nodeId, child);
  assert.equal(f.items.item(id).activeVersion, 1);
  assert.throws(() => f.items.version(id, 2), { code: 'ITEM_VERSION_NOT_FOUND' });
});

test('a root departure has no scope judgments', async t => {
  const f = fixture(t), root = f.repo.rootId();
  const id = f.claim(root, '根目标的条目。');
  await f.learn(root);
  const job = f.induction.enqueue(f.plan(root, 'node_leave'));
  assert.equal(modelView(job.input).scopeCheck, undefined);
  assert.throws(() => validateOutput('consolidation', inductionResult(job.input, { scope: [scopeDecision(id, true)] }), job.input),
    { code: 'INVALID_OUTPUT' });
  const { resultRef } = f.commit(job);
  assert.deepEqual(resultRef.scope, []);
  assert.deepEqual(resultRef.rejected, []);
});

test('lowest common goal uses the actual ancestry, including a source goal that is itself the parent', t => {
  const f = fixture(t), root = f.repo.rootId(), parent = f.seedGoal('合成上层'), a = f.seedGoal('甲', parent), b = f.seedGoal('乙', parent);
  assert.equal(lowestCommonGoal(f.repo, [a, b]), parent);
  assert.equal(lowestCommonGoal(f.repo, [a, parent]), parent);
  assert.equal(lowestCommonGoal(f.repo, [a, a]), a);
  assert.equal(lowestCommonGoal(f.repo, [a, f.seedGoal('外层')]), root);
});

test('induction keeps concrete and protected items and records a shared reason at the common goal', async t => {
  const f = fixture(t), parent = f.seedGoal('合成上级'), a = f.seedGoal('甲', parent), b = f.seedGoal('乙', parent);
  const first = await f.learn(a, '甲：原件需要校对。'), second = await f.learn(b, '乙：先问用途再写。');
  const ids = [
    f.claim(a, '对甲先核对目标和原件。', { refs: first.userSourceRefs }),
    f.claim(b, '对乙先核对用途和已有资料。', { refs: second.userSourceRefs }),
    f.claim(a, '甲如果涉及正式登记还必须找到日期。', { refs: first.userSourceRefs }),
    f.claim(b, '对乙写作开始前核对资料范围。', { refs: second.userSourceRefs, protectedItem: true }),
  ];
  f.asUser(); f.tree.setStatus(f.cmd({ nodeId: a, status: 'completed', sourceRefs: [] }, f.expected('tree_nodes', a)));
  assert.ok(!f.builder.build([b], 'main').itemVersions.some(row => row.itemId === ids[0]));
  const job = f.induction.enqueue(f.plan(a, 'node_complete'));
  assert.ok(job.input.understandings.some(item => item.nodeId === a && item.id === ids[2]), 'completed goals remain induction candidates');
  assert.equal(job.prompt.version, 'arcfold.tree.consolidation/8.0.0');
  assert.deepEqual(modelView(job.input).trigger, { reason: 'node_complete' });
  assert.doesNotMatch(JSON.stringify(modelView(job.input)), /sourceRefs|"ref"|modelBatch/);
  assert.ok(modelView(job.input).modeling.evidence.some(e => e.text === '甲：原件需要校对。'));
  const sources = [ids[0], ids[1], ids[3]];
  const proposal = principle(sources);
  const judgments = ids.map(id => judgment(id, sources.includes(id)));
  const done = f.commit(job, inductionResult(job.input, { judgments, principles: [proposal] }));
  assert.deepEqual(done.resultRef.rejected, []);
  assert.deepEqual(done.resultRef.judgments, judgments);
  const [adopted] = done.resultRef.principles, stored = f.items.version(adopted.itemId, 1);
  assert.equal(adopted.nodeId, parent);
  assert.deepEqual(adopted.sourceItemVersions, sources.map(itemId => ({ itemId, version: 1 })));
  assert.deepEqual(adopted.subsumedItemIds, ids.slice(0, 2));
  assert.equal(stored.sourceKind, 'assistant_inferred');
  assert.deepEqual(stored.sourceRefs, [...first.userSourceRefs, ...second.userSourceRefs]);
  assert.equal(stored.content, proposal.content);
  assert.deepEqual(ids.map(id => f.repo.get('tree_items', id).lifecycle), ['subsumed', 'subsumed', 'active', 'active']);
  assert.equal(f.repo.get('tree_items', ids[0]).subsumedBy, adopted.itemId);
  assert.equal(f.builder.build([b], 'main').itemVersions.some(row => row.itemId === ids[1]), false);
  f.asModel('verification', [a]);
  f.items.restore(f.cmd({ itemId: ids[0], version: 1, sourceRefs: first.userSourceRefs }, f.expected('tree_items', ids[0])));
  assert.equal(f.repo.get('tree_items', ids[0]).subsumedBy, null);
  assert.equal(f.repo.get('tree_items', ids[0]).lifecycle, 'active');
  assert.equal(f.repo.get('tree_nodes', a).status, 'completed');
  assert.equal(f.plan(a, 'node_complete'), null);
  assert.equal(f.jobs.commit(job.id, () => assert.fail('an adopted result must never run again')).status, 'committed');
});

async function checkDeduplicationWithNonInducibleDuplicate(t, judgeDuplicate) {
  const f = fixture(t), parent = f.seedGoal('合成上级'), a = f.seedGoal('甲', parent), b = f.seedGoal('乙', parent);
  const first = await f.learn(a, '甲：文件夹分为给人和给助手的两份。');
  const second = await f.learn(b, '乙：同一个文件夹仍分为这两份。');
  const keep = f.claim(a, '把同一个文件夹分成给人和给助手的两份。', { refs: first.userSourceRefs });
  const duplicate = f.claim(b, '同一个文件夹保留给人和给助手的两份。', { refs: second.userSourceRefs });
  const other = f.claim(a, '确定写作范围前先读已有资料。');
  const job = f.induction.enqueue(f.plan(a, 'node_leave'));
  const merge = { keepId: keep, mergeIds: [duplicate], reason: '同一文件夹有两条相同的安排。' };
  const judgments = [judgment(keep, true), judgment(other, true)];
  if (judgeDuplicate) judgments.push(judgment(duplicate, false));
  const result = f.commit(job, inductionResult(job.input, { merges: [merge], judgments,
    principles: [principle([keep, other])] })).resultRef;

  assert.deepEqual(result.merges, [{ ...merge, nodeId: parent }]);
  assert.deepEqual(result.principles, []);
  assert.deepEqual(result.rejected.map(row => row.code), ['INDUCTION_SOURCES']);
  assert.equal(f.repo.get('tree_items', keep).nodeId, parent);
  assert.equal(f.repo.get('tree_items', keep).lifecycle, 'active');
  assert.equal(f.items.version(keep, 1).content, '把同一个文件夹分成给人和给助手的两份。');
  assert.deepEqual(f.repo.get('tree_items', duplicate).mergedInto, { itemId: keep, version: 1 });
  assert.equal(f.repo.get('tree_items', duplicate).lifecycle, 'withdrawn');
  assert.deepEqual(f.items.version(duplicate, 1).sourceRefs, second.userSourceRefs);
  for (const id of [a, b]) {
    const activeIds = f.builder.build([id], 'main').itemVersions.map(row => row.itemId);
    assert.ok(activeIds.includes(keep));
    assert.ok(!activeIds.includes(duplicate));
  }
}

test('cross-goal deduplication moves the survivor while preserving an explicitly rejected arrangement',
  t => checkDeduplicationWithNonInducibleDuplicate(t, true));

test('cross-goal deduplication preserves a concrete arrangement when the duplicate has no judgment',
  t => checkDeduplicationWithNonInducibleDuplicate(t, false));

test('method deduplication preserves matching execution components and moves active hooks with their survivor', async t => {
  const f = fixture(t), parent = f.seedGoal('合成上级'), own = f.seedGoal('甲', parent), peer = f.seedGoal('乙', parent);
  await f.learn(own);
  const oldHook = method([f.ref]).hooks;
  const m1 = f.legacyMethod(own, '核对格式', oldHook), m2 = f.legacyMethod(peer, '校对格式', oldHook);
  const distinct = f.legacyMethod(peer, '核对格式', []);
  const job = f.induction.enqueue(f.plan(own, 'node_leave'));
  assert.deepEqual(job.input.methods.map(row => row.id).sort(), [m1, m2, distinct].sort());
  const group = (...mergeIds) => ({ keepId: m1, mergeIds, reason: '格式核对方法重复。' });
  const result = f.commit(job, inductionResult(job.input, { merges: [group(m2, distinct), group(m2)] })).resultRef;
  assert.deepEqual(result.rejected.map(row => row.code), ['INDUCTION_MERGE']);
  assert.deepEqual(result.merges, [{ ...group(m2), nodeId: parent }]);
  assert.equal(f.repo.get('tree_items', m2).mergedInto.itemId, m1);
  assert.equal(f.repo.get('tree_items', distinct).lifecycle, 'active');
  for (const hook of f.repo.list('tree_hooks', row => row.methodId === m1)) {
    assert.equal(hook.enabled, true);
    assert.equal(hook.scopeNodeId, parent);
  }
  assert.ok(f.repo.list('tree_hooks', row => row.methodId === m2).every(hook => !hook.enabled));
});

test('protected items and excerpts remain active when their merges fail and their judgments are omitted', async t => {
  const f = fixture(t), own = f.seedGoal('合成目标');
  await f.learn(own);
  const a = f.claim(own, '甲流程先说明写作用途。'), b = f.claim(own, '乙流程先说明写作范围。');
  const concrete = f.claim(own, '把素材文件夹分成给人和给助手的两份。');
  const protectedId = f.claim(own, '用户手写的安排。', { protectedItem: true });
  const long = f.claim(own, '合'.repeat(610) + '末尾还有重要条件。');
  const job = f.induction.enqueue(f.plan(own, 'node_leave'));
  const draft = modelView(job.input).understandings.find(row => row.id === long);
  assert.equal(count(draft.content), 600);
  assert.equal(draft.truncated, true);

  const result = f.commit(job, inductionResult(job.input, {
    merges: [protectedId, long].map(id => ({ keepId: a, mergeIds: [id], reason: '合成提议' })),
    judgments: [judgment(a, true), judgment(b, true), judgment(concrete, false)],
    principles: [principle([a, concrete]), principle([a, protectedId]), principle([a, long]), principle([a, b])],
  })).resultRef;
  assert.deepEqual(result.merges, []);
  assert.deepEqual(result.principles.map(row => row.subsumedItemIds), [[a, b]]);
  assert.deepEqual(result.rejected.map(({ partition, index, code }) => ({ partition, index, code })), [
    { partition: 'merges', index: 0, code: 'USER_PROTECTED' },
    { partition: 'merges', index: 1, code: 'INDUCTION_MERGE' },
    { partition: 'principles', index: 0, code: 'INDUCTION_SOURCES' },
    { partition: 'principles', index: 1, code: 'INDUCTION_SOURCES' },
    { partition: 'principles', index: 2, code: 'INDUCTION_SOURCES' },
  ]);
  assert.deepEqual([concrete, protectedId, long].map(id => f.repo.get('tree_items', id).lifecycle), ['active', 'active', 'active']);
  assert.ok(f.builder.build([own], 'main').itemVersions.some(row => row.itemId === concrete));
});

test('invalid judgments and retired output fields reject the whole output before writing', async t => {
  const f = fixture(t), own = f.seedGoal('合成目标');
  await f.learn(own);
  const a = f.claim(own, '原句甲。'), b = f.claim(own, '原句乙。');
  const excerpt = f.claim(own, '合'.repeat(610));
  const old = f.claim(own, '已归纳的旧条目。');
  f.asModel('consolidation', [own]);
  f.items.subsume(f.cmd({ itemId: old, version: 1, subsumedBy: a, sourceRefs: [f.ref] },
    { ...f.expected('tree_items', old), ...f.expected('tree_items', a) }));
  const job = f.induction.enqueue(f.plan(own, 'node_leave'));
  const output = inductionResult(job.input, {
    judgments: [judgment(a, true), judgment(b, true), judgment(excerpt, false)],
    principles: [principle([a, b])],
  });
  assert.deepEqual(validateOutput('consolidation', output, job.input), output);
  const withMerge = { ...output, merges: [{ keepId: a, mergeIds: [b, 'unknown'], reason: '合成提议' }] };
  for (const invalid of [
    { ...output, judgments: output.judgments.slice(1) },
    { ...withMerge, judgments: output.judgments.slice(1) },
    { ...output, judgments: [...output.judgments, judgment(a, true)] },
    { ...withMerge, judgments: [...output.judgments, judgment(b, false)] },
    { ...output, judgments: [...output.judgments, judgment(old, false)] },
    { ...output, judgments: [...output.judgments.slice(0, 2), judgment(excerpt, true)] },
    { ...output, judgments: [...output.judgments.slice(0, 2), judgment('unknown', false)] },
    { ...withMerge, judgments: [...output.judgments, judgment('unknown', false)] },
    { ...output, fidelity: [] },
    { ...output, principles: [{ ...output.principles[0], exceptions: '旧例外' }] },
    { ...output, principles: [{ ...output.principles[0], added: '' }] },
  ]) assert.throws(() => validateOutput('consolidation', invalid, job.input), { code: 'INVALID_OUTPUT' });
  const done = f.receive(job, { ...output, judgments: output.judgments.slice(1) });
  assert.equal(done.status, 'invalid_output');
  assert.equal(done.error.code, 'INVALID_OUTPUT');
  assert.equal(f.repo.get('tree_items', a).lifecycle, 'active');
  assert.equal(f.repo.get('tree_items', b).lifecycle, 'active');
  assert.ok(!f.repo.get('tree_nodes', own).inductionThroughTurnId);
});

test('legacy frozen induction cannot write with the new rules, and unsent work can be refrozen', async t => {
  const f = fixture(t), own = f.seedGoal('合成目标');
  await f.learn(own);
  const plan = f.plan(own, 'node_leave'), job = f.induction.enqueue(plan);
  const version = 'arcfold.tree.consolidation/6.0.0', promptHash = digest(version);
  f.repo.transaction(() => f.repo.save('tree_jobs',
    { ...job, prompt: { ...job.prompt, version, text: version, hash: promptHash }, promptHash, specificationHash: digest('old') },
    job.revision));
  assert.throws(() => f.jobs.prepare(job.id), { code: 'JOB_STALE' });
  f.jobs.transition(job.id, 'stale', { error: { code: 'JOB_STALE' } });
  const updated = f.induction.enqueue(plan);
  assert.equal(updated.id, job.id);
  assert.equal(updated.prompt.version, 'arcfold.tree.consolidation/8.0.0');
  assert.equal(f.commit(updated).status, 'committed');
});

test('a frozen induction cannot alter a changed item or turn; only unsent work may use the same stable job key', async t => {
  const f = fixture(t), own = f.seedGoal('合成目标'), first = f.claim(own, '可变的合成条目');
  const turn = await f.learn(own);
  const plan = f.plan(own, 'node_leave'), job = f.induction.enqueue(plan);
  f.asUser(); f.items.confirm(f.cmd({ itemId: first, version: 1 }, f.expected('tree_items', first)));
  assert.throws(() => f.jobs.prepare(job.id), { code: 'JOB_STALE' });
  f.jobs.transition(job.id, 'stale', { error: { code: 'JOB_STALE' } });
  const updated = f.induction.enqueue(plan);
  assert.equal(updated.id, job.id);
  assert.notEqual(updated.inputHash, job.inputHash);
  assert.deepEqual(updated.priorCheckpoints.map(row => row.inputHash), [job.inputHash]);
  f.jobs.prepare(updated.id); f.jobs.submit(updated.id);
  f.asUser(); f.tree.correctAssignment(f.cmd({ turnId: turn.id, nodeIds: [f.seedGoal('重新归属')], sourceRefs: [] }, f.expected('tree_turns', turn.id)));
  assert.throws(() => f.jobs.assertCurrent(f.jobs.get(job.id)), { code: 'JOB_STALE' });
});

test('budget requires over six thousand mounted characters and tracks one-fifth further growth on the same path', async t => {
  const f = fixture(t), parent = f.seedGoal('合成上级'), own = f.seedGoal('合成子目标', parent);
  const layers = (a, b) => [{ nodeId: own, chars: a }, { nodeId: parent, chars: b }];
  assert.equal(budgetInduction(layers(1600, 4400), null), null);
  assert.deepEqual(budgetInduction(layers(1601, 4400), null), { nodeId: parent, chars: 6001 });
  assert.equal(budgetInduction(layers(1600, 5599), 6000), null);
  assert.deepEqual(budgetInduction(layers(1600, 5600), 6000), { nodeId: parent, chars: 7200 });
  for (let i = 0; i < 8; i++) f.claim(parent, String(i) + '合'.repeat(650), { kind: 'fact' });
  for (let i = 0; i < 3; i++) f.claim(own, String(i) + '成'.repeat(650));
  assert.equal(f.plan(own), null, 'budget requires a committed learning checkpoint');
  await f.learn(own);
  const plan = f.plan(own);
  assert.equal(plan.pathChars, 6600);
  assert.equal(plan.nodeId, parent);
  const job = f.induction.enqueue(plan);
  assert.equal(f.induction.active(own), true);
  assert.equal(f.induction.active(parent), true);
  assert.equal(modelView(job.input).scopeCheck, undefined);
  assert.throws(() => validateOutput('consolidation', inductionResult(job.input, { scope: [scopeDecision(job.input.understandings[0].id)] }), job.input),
    { code: 'INVALID_OUTPUT' });
  assert.deepEqual(f.commit(job).resultRef.scope, []);
  assert.equal(f.repo.get('tree_nodes', own).inductionBudget[plan.pathKey], 6600);
  for (let i = 0; i < 2; i++) f.claim(own, String(i) + '新'.repeat(650));
  await f.learn(own);
  assert.equal(f.plan(own), null, '7800 has not increased 6600 by one fifth');
  const [entry] = f.builder.itemBodyCounts([f.repo.rootId(), parent, own]);
  assert.equal(entry.chars, 3000);
  f.claim(own, '达到增长边界。'.repeat(70));
  await f.learn(own);
  assert.ok(f.plan(own).pathChars >= 7920);
});

test('the native 0.8.1 compaction prompt and output path stay separate', () => {
  const old = compilePrompt('consolidation'), next = compilePrompt('consolidation', INDUCTION_PROTOCOL);
  assert.equal(old.hash, '5ca530ba25b821e49e9e3f8808198014bb34076d9995c09683e70feab5c7aa1f');
  assert.notEqual(next.hash, old.hash);
  const input = { ...envelope('consolidation'), outputProtocol: INDUCTION_PROTOCOL, understandings: [] };
  assert.throws(() => validateOutput('consolidation', minimal.consolidation, input), { code: 'INVALID_OUTPUT' });
  assert.deepEqual(validateOutput('consolidation', inductionResult(input), input), inductionResult(input));
});

test('historical scheduler compatibility: native departure runs checkpoint learning, its signal reflection, then induction', async t => {
  const f = await integratedFixture(t, ({ role, input }, { repo }) => {
    if (role === 'attribution') {
      const name = input.sources.find(source => source.role === 'user').text.split('：')[0];
      const node = repo.list('tree_nodes', row => row.name === name)[0];
      return { actions: [node ? { action: 'switch', nodeId: node.id } : { action: 'create', name, selected: true }], statusChanges: [] };
    }
    if (role === 'learning') return checkpointResult({ signals: input.turns.map(turn =>
      ({ type: 'intent_missed', turnId: turn.turnId, sourceId: turn.sources.find(source => source.role === 'user').id, subject: { kind: 'goal', id: input.scope.nodeId } })) });
    if (input?.outputProtocol === REFLECTION_PROTOCOL) return {
      attributions: input.signals.map(signal => ({ signalId: signal.id, itemId: null, followed: null, reason: '合成场景中没有对应条目' })), fixes: [], notes: [],
    };
    if (input?.outputProtocol === INDUCTION_PROTOCOL) return inductionResult(input);
    return '合成答复。';
  }, { historicalScheduler: true, requestTimeoutMs: 15000 });
  f.runtime.attribution.timers = { setTimeout: callback => setTimeout(callback, 30000), clearTimeout };
  const chat = await f.main('learn-reflect-induct');
  const first = await f.turn(chat, '甲：这句意思读错了。');
  const last = await f.turn(chat, '甲：又理解错了。');
  await f.turn(chat, '乙：现在切到另一件事。');
  const auxiliary = f.requests.filter(row => ['learning', 'verification', 'consolidation'].includes(row.role));
  assert.deepEqual(auxiliary.map(row => row.role), ['learning', 'verification', 'consolidation']);
  assert.deepEqual(auxiliary.map(row => f.jobs.get(row.input.jobId).status), ['committed', 'committed', 'committed']);
  assert.equal(auxiliary[2].input.trigger.reason, 'node_leave');
  assert.equal(f.jobs.get(auxiliary[2].input.jobId).input.induction.turnId, last.id);
  assert.equal(f.repo.get('tree_nodes', first.nodeIds[0]).learnedThroughTurnId, last.id);
});
