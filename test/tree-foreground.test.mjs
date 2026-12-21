import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './fixtures/tree-context/helpers.mjs';
import { integratedFixture } from './fixtures/tree-integration/native.mjs';
import { minimal } from './fixtures/tree-model/contracts.mjs';
import { checkpointResult } from './fixtures/tree-learning/helpers.mjs';
import { compilePrompt, validateOutput } from '../src/tree/prompts.mjs';
import { refreshItemReads } from '../src/tree/context.mjs';

function undo(f, turn, nodeId) {
  f.asUser();
  return f.tree.undoUnselected(f.cmd({ turnId: turn.id, nodeId }, {
    ...f.expected('tree_nodes', nodeId), ...f.expected('tree_turns', turn.id),
  })).result;
}

test('S01 only selected creations own experience, undo does not relocate a turn or schedule jobs', async t => {
  const f = setup(t);
  f.owner.output = () => ({ actions: [{ action: 'create', name: '简历', selected: false },
    { action: 'create', name: '作品集', selected: true }], statusChanges: [] });
  const turn = await f.attributed(f.begin('main', 1, '简历和作品集都要做，今天只做作品集。'));
  assert.equal(turn.fallback, null);
  const [cv, portfolio] = turn.createdNodeIds;
  assert.deepEqual(turn.nodeIds, [portfolio]);
  assert.deepEqual(turn.ancestorPaths, [[f.repo.rootId(), portfolio]]);
  assert.equal(f.repo.get('tree_nodes', cv).lastOwnTurnAt, null);
  assert.deepEqual(f.repo.list('tree_links').map(l => l.nodeId), [portfolio]);
  const jobs = f.repo.list('tree_jobs').length;
  assert.deepEqual(undo(f, turn, cv).jobs, []);
  assert.equal(f.repo.get('tree_nodes', cv).deleted, true);
  assert.deepEqual(f.repo.get('tree_turns', turn.id), turn);
  assert.equal(f.repo.list('tree_jobs').length, jobs);
});

test('S01 ordered actions, parent insertion, rollback, and preservation of previously used goals', async t => {
  const f = setup(t), child = f.create('初稿');
  const apply = async (n, actions) => {
    f.owner.output = () => ({ actions, statusChanges: [] });
    const request = f.begin('main', n);
    const turn = await f.attributed(request);
    f.finish(request);
    return turn;
  };
  const choose = { action: 'continue', nodeId: child };
  const first = await apply(1, [{ action: 'rename', nodeId: child, name: '文章', reason: '明确结果' }, choose,
    { action: 'add_parent', nodeId: child, name: '作品集', reason: '共同目的', selected: false }, choose]);
  assert.equal(first.fallback, null);
  assert.deepEqual(first.nodeIds, [child]);
  const [parent] = first.createdNodeIds;
  assert.equal(f.repo.get('tree_nodes', child).parentId, parent);
  assert.throws(() => undo(f, first, parent), { code: 'NEED_ASSIGNMENT_CORRECTION' });
  const blank = { action: 'create_child', parentId: parent, name: '仅建', selected: false };
  const second = await apply(2, [blank]);
  assert.ok(second.fallback);
  assert.deepEqual(second.nodeIds, [child]);
  assert.deepEqual(second.createdNodeIds, []);
  assert.equal(f.repo.list('tree_nodes', n => n.name === blank.name).length, 0);
  const third = await apply(3, [blank, choose]);
  const [empty] = third.createdNodeIds;
  await apply(4, [{ action: 'switch', nodeId: empty }]);
  assert.throws(() => undo(f, third, empty), { code: 'NEED_ASSIGNMENT_CORRECTION' });
});

test('S01 frozen protocol controls parsing, no background knowledge at attribution, branch fallback is bounded', async t => {
  const f = setup(t), branch = f.create('当前分支'), sibling = f.create('其他分支');
  f.owner.targetNodeId = sibling;
  const previous = f.begin('main', 1); await f.attributed(previous); f.finish(previous);
  f.repo.transaction(() => {
    const meta = f.repo.meta();
    f.repo.save('tree_meta', { ...meta, attributionSelections: { main: { nodeId: branch, revision: 1 } } }, meta.revision);
  });
  const req = f.begin('main', 2), { input } = f.attribution.freeze('main', 2, [req.message]);
  assert.deepEqual(input.context, []); assert.deepEqual(input.knownItems, []);
  assert.deepEqual(input.allowedIds.nodeIds, [branch]);
  const legacy = { actions: [{ action: 'create_child', name: '旧任务', parentId: branch }], statusChanges: [] };
  assert.deepEqual(validateOutput('attribution', legacy, { ...input, outputProtocol: undefined }), legacy);
  assert.throws(() => validateOutput('attribution', legacy, input), { code: 'INVALID_OUTPUT' });
  f.owner.output = () => legacy;
  const fallback = await f.attributed(req);
  assert.ok(fallback.fallback);
  assert.deepEqual(fallback.nodeIds, [branch]);
});

test('S02 shared ancestors expose a single safe handle. Withdrawal removes the model copy of a read', t => {
  const f = setup(t), group = f.create('产品'), a = f.create('预览', group), b = f.create('计划', group);
  f.asModel('learning', [group]);
  const content = '自动更新。' + '有条件'.repeat(240) + '但不能发布。';
  const [itemId] = f.propose(group, { understandings: [{ content, source: 'assistant_inferred', sourceRefs: [f.ref] }] }).understandings.itemIds;
  const snapshot = f.builder.build([a, b]);
  assert.deepEqual(snapshot.itemVersions, [{ itemId, version: 1 }]);
  const layer = snapshot.segments.find(s => s.nodeId === group);
  assert.doesNotMatch(layer.text, /自动更新/);
  assert.match(layer.text, /版本 1.*助手推断.*arcfold_read_item/);
  assert.equal(f.builder.readableItem(snapshot.ancestorPaths.flat(), itemId).version.content, content);
  const reads = new Set(['read']);
  const messages = [{ role: 'tool', toolCallId: 'read', content: [{ text: JSON.stringify({ ok: true, value: { itemId, scopeNodeId: group, version: 1, content } }) }] }];
  assert.deepEqual(refreshItemReads(messages, snapshot, reads).suppliedReadVersions, snapshot.itemVersions);
  f.builder.resolveSource = () => null;
  const next = f.builder.build([a, b]);
  assert.deepEqual(next.itemVersions, []);
  assert.equal(f.builder.readableItem([group], itemId), null);
  assert.doesNotMatch(JSON.stringify(refreshItemReads(messages, next, reads)), /自动更新/);
  assert.match(messages[0].content[0].text, /自动更新/);
});

test('S03 compiled instructions and episode envelope', () => {
  const main = compilePrompt('main').text, goals = compilePrompt('attribution').text;
  for (const phrase of ['第一版方案', '用户明确接受代价', '没有授权先取得授权', '核实执行结果', '不把推断逐条交回']) assert.ok(main.includes(phrase));
  assert.doesNotMatch(main, /助手推断在重要判断前确认/);
  assert.match(goals, /只提及、作对照/);
  assert.doesNotMatch(goals, /不能漏掉本轮明确涉及/);
  const envelope = { role: 'learning', outputProtocol: 'episode-v1' };
  assert.deepEqual(validateOutput('learning', { groups: [] }, envelope), { groups: [] });
  for (const bad of [[], null, 'bad']) assert.throws(() => validateOutput('learning', bad, envelope));
});

test('S12 native item read is removed after an immediate correction; next request and withdrawal use current view', async t => {
  let mode, step, itemId;
  const received = [];
  const f = await integratedFixture(t, ({ role, body, input }) => {
    if (role === 'attribution') return { actions: [{ action: 'continue', nodeId: input.scope.nodeIds[0] }], statusChanges: [] };
    if (role === 'learning') return input.outputProtocol === 'episode-v1' ? { groups: [], matches: [] } : checkpointResult();
    if (role !== 'main') return minimal[role];
    received.push({ mode, messages: body.messages });
    const table = body.messages.flatMap(m => m.content ?? []).flatMap(block => {
      try { const v = JSON.parse(block.text); return v.logicalTurnId ? [v] : []; } catch { return []; }
    }).at(-1);
    const sourceIds = [table.evidence[0].id];
    const tool = (name, args) => ({ tool: { id: mode + '-' + step, name, args } });
    step++;
    if (step === 1 && mode === 'remember') return tool('arcfold_remember', { kind: 'understanding', content: 'OLD_CLAIM', sourceIds });
    if (step === 1 && mode === 'correct') return tool('arcfold_read_item', { itemId, expectedVersion: 1 });
    if (step === 2 && mode === 'correct') return tool('arcfold_revise', { itemId, expectedVersion: 1, action: 'rewrite', content: 'NEW_CLAIM', sourceIds });
    if (step === 1 && mode === 'withdraw') return tool('arcfold_revise', { itemId, expectedVersion: 2, action: 'withdraw', sourceIds });
    return '合成答复';
  }, { requestTimeoutMs: 12000 });
  const agent = await f.main('foreground-direct');
  async function send(stage, text) { mode = stage; step = 0; await f.turn(agent, text); }
  await send('remember', '以后记住本地预览可以重建');
  itemId = f.repo.list('tree_items', row => row.kind === 'understanding')[0].id;
  await send('correct', '纠正，仅限可回滚的临时预览');
  assert.equal(f.repo.get('tree_items', itemId).activeVersion, 2);
  assert.equal(step, 3);
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'tool/result' && e.data.message.toolCallId === 'correct-1').length, 1);
  const background = () => JSON.stringify(received.at(-1).messages);
  assert.doesNotMatch(background(), /OLD_CLAIM/);
  assert.match(background(), /NEW_CLAIM/);
  assert.ok(f.repo.list('tree_exposures').some(e => e.suppliedReadVersions?.some(v => v.itemId === itemId)));
  await send('next', '再做一次本地临时预览');
  assert.match(background(), /NEW_CLAIM/);
  assert.doesNotMatch(background(), /OLD_CLAIM/);
  await send('withdraw', '撤回该认识');
  assert.equal(f.repo.get('tree_items', itemId).lifecycle, 'withdrawn');
  assert.doesNotMatch(background(), /NEW_CLAIM|OLD_CLAIM/);
});
