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
  function claim(nodeId, content, { refs = [f.ref], kind = 'understanding', protectedItem = false } = {}) {
    if (protectedItem) f.asUser(); else f.asModel('learning', [nodeId]);
    const partition = kind === 'understanding' ? 'understandings' : 'facts';
    return items.commitProposal(f.cmd({ nodeId, [partition]: [{ content, source: 'user_expressed', sourceRefs: refs }] }))
      .result[partition].itemIds[0];
  }
  function legacyMethod(nodeId, action, hooks = []) {
    f.asModel('learning', [nodeId]);
    const old = method([f.ref]);
    return items.commitLegacyProposal(f.cmd({ nodeId, understandings: [], methods: [{ ...old, short: { ...old.short, action }, hooks }], supplements: [] })).result.methods.itemIds[0];
  }
  const plan = (nodeId, reason = null) => induction.plan(f.repo.get('tree_nodes', nodeId), reason);
  function commit(job, output) {
    f.jobs.prepare(job.id);
    f.jobs.submit(job.id);
    f.jobs.receive(job.id, { message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(output) }] },
      nativeLogRef: 'synthetic-induction#1', eventsHash: digest(output) });
    assert.equal(f.jobs.validate(job.id).status, 'validated');
    return f.jobs.commit(job.id, (result, context) => induction.applyResult(result, context));
  }
  return { ...f, induction, items, learn, claim, legacyMethod, plan, commit };
}

const group = (sourceIds, content = '先核对目的和资料，再决定要写的范围。', exceptions = '') =>
  ({ sourceIds, content, exceptions, reason: '这几项都要求先检查后再写。', added: '' });
const covers = (group, covered, missing = null, induction = 0) => group.sourceIds.map((sourceId, index) =>
  ({ induction, sourceId, covered: covered[index], missing: covered[index] ? '' : missing ?? '缺少原条目的使用条件。' }));

test('lowest common goal uses the actual ancestry, including a source goal that is itself the parent', t => {
  const f = fixture(t), root = f.repo.rootId(), parent = f.seedGoal('合成上层'), a = f.seedGoal('甲', parent), b = f.seedGoal('乙', parent);
  assert.equal(lowestCommonGoal(f.repo, [a, b]), parent);
  assert.equal(lowestCommonGoal(f.repo, [a, parent]), parent);
  assert.equal(lowestCommonGoal(f.repo, [a, a]), a);
  assert.equal(lowestCommonGoal(f.repo, [a, f.seedGoal('外层')]), root);
});

test('induction records the common goal, complete original provenance and fidelity; only covered unprotected sources leave', async t => {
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
  assert.equal(job.prompt.version, 'arcfold.tree.consolidation/6.0.0');
  assert.deepEqual(modelView(job.input).trigger, { reason: 'node_complete' });
  assert.doesNotMatch(JSON.stringify(modelView(job.input)), /sourceRefs|"ref"|甲：原件需要校对/);
  const g = group(ids, undefined, '用户已直接给出材料时沿用该材料。'), fidelity = covers(g, [true, true, false, true]);
  const done = f.commit(job, inductionResult({ inductions: [g], fidelity }));
  assert.deepEqual(done.resultRef.rejected, []);
  const [adopted] = done.resultRef.inductions, stored = f.items.version(adopted.itemId, 1);
  assert.equal(adopted.nodeId, parent);
  assert.deepEqual(adopted.fidelity, fidelity);
  assert.deepEqual(adopted.sourceItemVersions, ids.map(itemId => ({ itemId, version: 1 })));
  assert.deepEqual(adopted.subsumedItemIds, ids.slice(0, 2));
  assert.equal(stored.sourceKind, 'assistant_inferred');
  assert.deepEqual(stored.sourceRefs, [...first.userSourceRefs, ...second.userSourceRefs]);
  assert.match(stored.content, /用户已直接给出材料时沿用该材料/);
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

test('duplicate merges are local to the same goal and preserve the survivor and its execution components', async t => {
  const f = fixture(t), own = f.seedGoal('甲'), peer = f.seedGoal('乙');
  await f.learn(own);
  const a = f.claim(own, '先校对格式。'), b = f.claim(own, '先核对格式。'), other = f.claim(peer, '先校对格式。');
  const oldHook = method([f.ref]).hooks;
  const m1 = f.legacyMethod(own, '核对格式', oldHook), m2 = f.legacyMethod(own, '校对格式', oldHook), m3 = f.legacyMethod(own, '核对格式', []);
  const job = f.induction.enqueue(f.plan(own, 'node_leave'));
  assert.deepEqual(job.input.methods.map(row => row.id).sort(), [m1, m2, m3].sort());
  const kind = (keepId, ...mergeIds) => ({ keepId, mergeIds, reason: '同层合成重复' });
  const result = f.commit(job, inductionResult({ merges: [kind(a, b, other), kind(a, b), kind(m1, m2, m3), kind(m1, m2)] })).resultRef;
  assert.deepEqual(result.rejected.map(row => row.code), ['INDUCTION_MERGE', 'INDUCTION_MERGE']);
  assert.deepEqual(result.merges.map(row => row.mergeIds), [[b], [m2]]);
  assert.equal(f.repo.get('tree_items', b).subsumedBy, a);
  assert.equal(f.repo.get('tree_items', m2).subsumedBy, m1);
  assert.equal(f.repo.get('tree_items', other).lifecycle, 'active');
  assert.equal(f.repo.get('tree_items', m3).lifecycle, 'active');
  assert.ok(f.builder.activeItems([own]).some(row => row.item.id === m1));
  assert.ok(!f.builder.activeItems([own]).some(row => row.item.id === m2));
});

test('short or incomplete fidelity, protected merges and truncated originals preserve the originals', async t => {
  const f = fixture(t), own = f.seedGoal('合成目标');
  await f.learn(own);
  const a = f.claim(own, '原句甲。'), b = f.claim(own, '原句乙。');
  const protectedId = f.claim(own, '受保护的原句。', { protectedItem: true });
  const long = f.claim(own, '合'.repeat(610) + '尾部有重要例外。');
  const job = f.induction.enqueue(f.plan(own, 'node_leave'));
  const draft = modelView(job.input).understandings.find(row => row.id === long);
  assert.equal(count(draft.content), 600);
  assert.equal(draft.truncated, true);
  const groups = [group([a, b]), group([a, b]), group([a, long])];
  const result = f.commit(job, inductionResult({ merges: [{ keepId: a, mergeIds: [protectedId], reason: '合成提议' }],
    inductions: groups, fidelity: [...covers(groups[0], [true, false]), ...covers(groups[1], [true, true], null, 1).slice(0, 1),
      ...covers(groups[2], [true, true], null, 2)] })).resultRef;
  assert.deepEqual(result.inductions, []);
  assert.deepEqual(result.rejected.map(row => row.code), ['USER_PROTECTED', 'INDUCTION_FIDELITY', 'INDUCTION_FIDELITY', 'INDUCTION_SOURCES']);
  assert.ok(f.repo.list('tree_items').every(item => item.lifecycle === 'active'));
});

test('unsupported claims and missing added results reject only their groups', async t => {
  const f = fixture(t), own = f.seedGoal('合成目标');
  await f.learn(own);
  const alignment = ['文章', '说明', '图解'].map(kind => f.claim(own, `写${kind}时概念和结构要对齐。`));
  const location = ['卡片', '清单'].map(kind => f.claim(own, `${kind}开头注明适用对象。`));
  const review = ['标题', '小结'].map(kind => f.claim(own, `${kind}写完后校对。`));
  const added = '只有概念和结构对齐，才可能形成连贯表达。';
  const unsupported = { ...group(alignment, added), added };
  const supported = group(location, '开头注明适用对象。');
  const malformed = group(review, '写完后校对。');
  delete malformed.added;
  const job = f.induction.enqueue(f.plan(own, 'node_leave'));
  const result = f.commit(job, inductionResult({
    inductions: [unsupported, supported, malformed],
    fidelity: [...covers(unsupported, [true, true, true]), ...covers(supported, [true, true], null, 1),
      ...covers(malformed, [true, true], null, 2)],
  })).resultRef;

  assert.equal(result.inductions.length, 1);
  assert.deepEqual(result.inductions[0].subsumedItemIds, location);
  assert.deepEqual(result.rejected.map(({ partition, index, code }) => ({ partition, index, code })), [
    { partition: 'inductions', index: 0, code: 'INDUCTION_ADDED' },
    { partition: 'inductions', index: 2, code: 'INVALID_SHAPE' },
  ]);
  assert.equal(result.rejected[0].added, added);
  const active = f.builder.activeItems([own]).map(({ item }) => item.id);
  assert.deepEqual(new Set(active), new Set([...alignment, ...review, result.inductions[0].itemId]));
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
  f.commit(job, inductionResult());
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
  const input = { ...envelope('consolidation'), outputProtocol: INDUCTION_PROTOCOL };
  assert.throws(() => validateOutput('consolidation', minimal.consolidation, input), { code: 'INVALID_OUTPUT' });
  assert.deepEqual(validateOutput('consolidation', inductionResult(), input), inductionResult());
});

test('native departure runs checkpoint learning, its signal reflection, then induction', async t => {
  const f = await integratedFixture(t, ({ role, input }, { repo }) => {
    if (role === 'attribution') {
      const name = input.sources.find(source => source.role === 'user').text.split('：')[0];
      const node = repo.list('tree_nodes', row => row.name === name)[0];
      return { actions: [node ? { action: 'switch', nodeId: node.id } : { action: 'create', name }], statusChanges: [] };
    }
    if (role === 'learning') return checkpointResult({ signals: input.turns.map(turn =>
      ({ type: 'misread', turnId: turn.turnId, sourceId: turn.sources.find(source => source.role === 'user').id })) });
    if (input?.outputProtocol === REFLECTION_PROTOCOL) return {
      attributions: input.signals.map(signal => ({ signalId: signal.id, itemId: null, followed: null, reason: '合成场景中没有对应条目' })), fixes: [], notes: [],
    };
    if (input?.outputProtocol === INDUCTION_PROTOCOL) return inductionResult();
    return '合成答复。';
  }, { requestTimeoutMs: 15000 });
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
