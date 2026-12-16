import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './fixtures/tree-context/helpers.mjs';
import { digest } from '../src/tree/contracts.mjs';
import { method } from './fixtures/tree-domain/helpers.mjs';
import { nativeContext, complete } from './fixtures/tree-context/native.mjs';
import { active, load, answer, calls, textOf, assertPairs, save } from './fixtures/tree-host/support.mjs';
import { ownedCompactionClass } from '../src/tree/host-context.mjs';
import { minimal } from './fixtures/tree-model/contracts.mjs';
import { CONTRACT, canonicalJson } from '../src/tree/contracts.mjs';
import { join } from 'node:path';
import { backgroundTextBytes, ContextBuilder, planTreeContext, renderLayer, visibleTreeItems } from '../src/tree/context.mjs';
import { ExperienceService } from '../src/tree/experience.mjs';
import { TreeService } from '../src/tree/tree.mjs';

const understandingRow = (id, content, version = 1) => ({ id, content, version, source: 'user_expressed', validation: 'unverified' });
function selectedLayer(nodeId, understandings, experience = null, own = true) {
  const layerRows = renderLayer({ target: { id: nodeId, name: nodeId, status: 'active' },
    items: understandings.map(row => ({ id: row.id, type: '理解', itemVersion: row.version, text: row.content + '；用户表达；未核验' })),
    experience, children: [], probes: [] });
  return { key: 'node:' + nodeId, nodeId, own, layerRows, version: digest(layerRows),
    text: [...layerRows.map(r => r.text), '同一编号以最后一行为准；标为撤回的不再适用。'].join('\n') };
}
const selected = (...segments) => ({ segments, itemVersions: segments.flatMap(segment =>
  segment.layerRows.filter(r => r.itemVersion !== undefined).map(r => ({ itemId: r.id, version: r.itemVersion }))) });
const retained = plan => [...plan.retained, ...plan.additions];

test('only changed rows are appended and their effective versions match the full layer', () => {
  const root = selectedLayer('root', [understandingRow('root-item', '根目标保留')]);
  const steady = understandingRow('steady', '这个未变化的事实。'.repeat(100));
  const summary = { version: 1, oneLine: '概要保持', body: { status: '进展保持', next: '旧下一步', pending: ['待定保持'] } };
  const before = selected(root, selectedLayer('goal', [steady, understandingRow('rewrite', '原版'), understandingRow('remove', '将被撤回')], summary));
  const base = planTreeContext(before, [], () => true).additions;
  const after = selected(root, selectedLayer('goal', [steady, understandingRow('rewrite', '新版\n第二行', 2), understandingRow('add', '新条目')],
    { ...summary, version: 2, body: { ...summary.body, next: '新下一步' } }));
  const plan = planTreeContext(after, base, () => true);
  assert.deepEqual(plan.retire, []);
  assert.deepEqual(plan.retained, base);
  const [delta] = plan.additions;
  assert.equal(plan.additions.length, 1);
  assert.equal(delta.source.layer.mode, 'changes');
  assert.deepEqual(delta.source.layer.rows.map(r => r.id), ['rewrite', 'add', 'goal/下一步', 'remove']);
  assert.deepEqual(delta.source.itemVersions, [{ itemId: 'rewrite', version: 2 }, { itemId: 'add', version: 1 }]);
  assert.match(delta.content[0].text, /rewrite 理解 · 新版 ↵ 第二行/);
  assert.match(delta.content[0].text, /^remove 撤回$/m);
  assert.doesNotMatch(delta.content[0].text, /进展保持|待定保持|这个未变化/);
  assert.equal(Object.hasOwn(delta.source, 'sourceRefs'), false);
  assert.deepEqual(visibleTreeItems(after, retained(plan)), after.itemVersions);
  assert.throws(() => visibleTreeItems(after, base), { code: 'CONTEXT_STALE' });
  assert.deepEqual(planTreeContext(after, retained(plan), () => true).additions, []);
});

test('accumulated changes over one full layer replace just that layer and restart its byte count', () => {
  const root = selectedLayer('root', []);
  const steady = understandingRow('steady', 'stable text '.repeat(90));
  const snapshot = (value, version) => selected(root, selectedLayer('goal', [steady, understandingRow('changing', value.repeat(38), version)]));
  const first = snapshot('initial text ', 1), firstMessages = planTreeContext(first, [], () => true).additions;
  const second = snapshot('updated text ', 2), firstChange = planTreeContext(second, firstMessages, () => true);
  assert.equal(firstChange.additions[0].source.layer.mode, 'changes');
  const third = snapshot('updated more ', 3);
  const firstChangeBytes = Buffer.byteLength(firstChange.additions[0].content[0].text), half = Buffer.byteLength(third.segments[1].text) / 2;
  assert.ok(firstChangeBytes <= half && firstChangeBytes * 2 > half, 'one change fits; two cross the threshold');
  let plan = planTreeContext(third, retained(firstChange), () => true);
  assert.equal(plan.additions[0].source.layer.mode, 'changes', 'no rebuild at the old half-layer limit');
  assert.deepEqual(plan.retire, []);
  let version = 4;
  for (; version <= 8; version++) {
    const next = snapshot('next update ' + version, version);
    const previous = retained(plan);
    plan = planTreeContext(next, previous, () => true);
    if (plan.retire.length) {
      assert.deepEqual(plan.retained, [firstMessages[0]]);
      assert.deepEqual(plan.retire, previous.slice(1));
      assert.equal(plan.additions[0].source.layer.mode, 'full');
      assert.deepEqual(visibleTreeItems(next, retained(plan)), next.itemVersions);
      break;
    }
  }
  assert.ok(version <= 8);
  const after = snapshot('after resend ', version + 1);
  assert.equal(planTreeContext(after, retained(plan), () => true).additions[0].source.layer.mode, 'changes');
  const partial = planTreeContext(second, [firstMessages[0], ...firstChange.additions], () => true);
  assert.deepEqual(partial.retire, firstChange.additions);
  assert.equal(partial.additions[0].source.layer.mode, 'full');
});

test('resuming a legacy layer emits one full layer and keeps other current messages in place', () => {
  const root = selectedLayer('root', []), goal = selectedLayer('goal', [understandingRow('item', '当前内容')]);
  const snapshot = selected(root, goal), [rootMessage] = planTreeContext(snapshot, [], () => true).additions;
  const old = { source: { kind: 'arcfold/tree-context', componentKey: goal.key, componentVersion: goal.version, sourceRefs: [] },
    content: [{ type: 'text', text: '{"legacy":true}' }] };
  const plan = planTreeContext(snapshot, [rootMessage, old], () => true);
  assert.deepEqual(plan.retained, [rootMessage]);
  assert.deepEqual(plan.retire, [old]);
  assert.equal(plan.additions[0].source.layer.mode, 'full');
  assert.ok(visibleTreeItems(snapshot, retained(plan)).length);
  assert.deepEqual(planTreeContext(snapshot, retained(plan), () => true).additions, []);
});

test('experience settles once with original user/assistant/tool references, excluding injected context and reasoning', async t => {
  const f = setup(t), input = f.begin(), turn = await f.attributed(input); f.finish(input); const first = f.settle(turn.id), again = f.settle(turn.id);
  assert.deepEqual(first, again); assert.equal(first.result.learningIntents.length, 0);
  const saved = f.repo.get('tree_turns', turn.id); assert.deepEqual(saved.sourceRefs, turn.sourceRefs); assert.equal(saved.experienceRefs.length, 4);
  const material = f.experience.material(saved), text = JSON.stringify(material.sources); assert.equal(text.includes('PRIVATE_PROGRAM_BACKGROUND'), false); assert.equal(text.includes('PRIVATE_REASONING'), false); assert.ok(text.includes('合成工具结果'));
  assert.deepEqual(material.sources.map(s => s.origin), ['user', 'tool-call', 'tool', 'model']);
});
test('two sessions share one node; interrupted experience is retained without a successful learning intent', async t => {
  const f = setup(t);
  for (const [sessionId, kind] of [['a', 'completed'], ['b', 'cancelled']]) { const input = f.begin(sessionId), turn = await f.attributed(input); f.finish(input, { reason: { kind } }); f.settle(turn.id); }
  assert.equal(f.experience.turns(f.repo.rootId()).length, 2); assert.equal(f.repo.list('tree_jobs', j => j.triggerKind === 'settled_main_turn').length, 0);
  assert.deepEqual(new Set(f.experience.turns(f.repo.rootId()).map(t => t.status)), new Set(['settled', 'interrupted']));
});
test('scope switch persists leave before cancellation and blocks dispatch until enter; superseded cancellation cannot resurrect old scope', async t => {
  const f = setup(t), a = f.create('A'), b = f.create('B'), input = f.begin(); f.owner.targetNodeId = a; const turn = await f.attributed(input);
  await f.builder.activate(input.sessionId, turn.id); const first = f.builder.capture(input.sessionId);
  f.asUser(); f.tree.correctAssignment(f.cmd({ turnId: turn.id, nodeIds: [b], sourceRefs: [] }, f.expected('tree_turns', turn.id)));
  assert.throws(() => f.builder.capture(input.sessionId), { code: 'SCOPE_STALE' });
  let release; const blocked = new Promise(r => { release = r; }), changing = f.builder.activate(input.sessionId, turn.id, { cancelPrevious: async () => { assert.equal(f.builder.scope(input.sessionId).phase, 'leaving'); await blocked; } });
  assert.throws(() => f.builder.capture(input.sessionId), { code: 'SCOPE_STALE' }); release(); const final = await changing;
  assert.ok(final.epoch > first.scopeEpoch); assert.deepEqual(final.nodeIds, [b]); assert.ok(final.enterEvents.some(e => e.nodeId === b));
  assert.throws(() => f.builder.assertCurrent(input.sessionId, first), { code: 'CONTEXT_STALE' }); assert.ok(a);
});
test('ancestor rules and directories deduplicate; sibling private content stays out of the minimal overview', t => {
  const f = setup(t), a = f.create('A'), b = f.create('B'); f.asModel('learning', [f.repo.rootId()]);
  f.propose(f.repo.rootId(), { understandings: [{ content: '共同理解', source: 'assistant_inferred', sourceRefs: [f.ref] }], methods: [{ ...method([f.ref]), long: { name: '目录名', description: '目录描述', whenToUse: '开始时', steps: 'LONG_PRIVATE_STEPS', pitfalls: '', verify: '' } }] });
  f.asModel('learning', [b]); f.propose(b, { understandings: [{ content: 'SIBLING_PRIVATE_FACT', source: 'assistant_inferred', sourceRefs: [f.ref] }] });
  const built = f.builder.build([a]); const text = built.segments.map(s => s.text).join('\n'); assert.ok(text.includes('共同理解')); assert.ok(text.includes('目录描述')); assert.equal(text.includes('LONG_PRIVATE_STEPS'), false); assert.equal(text.includes('SIBLING_PRIVATE_FACT'), false);
  assert.equal(f.builder.build([a, b]).segments.filter(s => s.nodeId === f.repo.rootId()).length, 1);
});
test('main selects current goals first, sorts by current version and caps each item body', t => {
  const f = setup(t), root = f.repo.rootId(), group = f.create('合成分组');
  const a = f.create('合成甲', group), branch = f.create('合成子组', group), b = f.create('合成乙', branch);
  const claim = content => ({ content, source: 'user_expressed', sourceRefs: [f.ref] });
  const at = second => { f.repo.now = () => `2026-01-01T00:00:${String(second).padStart(2, '0')}.000Z`; };
  f.asModel('learning', [a]); at(1);
  const [changed, folded] = f.propose(a, { understandings: [claim('合成旧版'), claim('合成已归纳')] }).understandings.itemIds;
  at(2);
  const [fact] = f.items.commitProposal(f.cmd({ nodeId: a, facts: [claim('🧭'.repeat(641) + '合成全文尾部')] })).result.facts.itemIds;
  at(3);
  f.items.commitProposal(f.cmd({ nodeId: a, developments: [{ targetId: changed, targetVersion: 1, ...claim('合成新版'), basis: '合成发展依据' }] }, f.expected('tree_items', changed)));
  at(4);
  f.asModel('consolidation', [a]); f.items.subsume(f.cmd({ itemId: folded, version: 1, subsumedBy: changed, sourceRefs: [f.ref] },
    { ...f.expected('tree_items', folded), ...f.expected('tree_items', changed) }));
  // Updating item metadata must not move an older version to the top.
  f.repo.transaction(() => { const item = f.repo.get('tree_items', fact); f.repo.save('tree_items', { ...item, validation: 'supported' }, item.revision); });
  const snapshot = f.builder.build([a, b]);
  assert.deepEqual(snapshot.segments.filter(s => s.nodeId).map(s => s.nodeId), [a, b, branch, group, root]);
  assert.deepEqual(snapshot.ancestorPaths, [[root, group, a], [root, group, branch, b]]);
  const main = snapshot.segments.find(s => s.nodeId === a), visible = main.layerRows.filter(row => row.itemVersion !== undefined);
  assert.deepEqual(visible.map(r => [r.id, r.itemVersion]), [[changed, 2], [fact, 1]]);
  assert.match(visible[0].text, /合成新版.*前一版 合成旧版.*发展依据 合成发展依据/);
  const prefix = fact + ' 事实 · ', hint = `…（已截断，使用 arcfold_read_item 读取条目 ${fact} 全文）`;
  assert.ok(visible[1].text.startsWith(prefix + '用户表达；已有支持；'));
  assert.ok(visible[1].text.endsWith(hint));
  assert.equal([...visible[1].text.slice(prefix.length, -hint.length)].length, 600);
  assert.doesNotMatch(visible[1].text, /[\uD800-\uDFFF]/u);
  assert.doesNotMatch(main.text, /合成全文尾部|合成已归纳/);
  assert.equal(f.builder.readableItem([a], folded), null);
  assert.equal(f.builder.build([a], 'learning').itemVersions.some(v => v.itemId === fact), false);
});

test('current long instructions become an ancestor directory, and main omits summary decisions', t => {
  const f = setup(t), goal = f.create('合成事项'), child = f.create('合成子事项', goal);
  f.asModel('learning', [goal]);
  const [target] = f.propose(goal, { understandings: [{ content: '合成依据', source: 'user_expressed', sourceRefs: [f.ref] }] }).understandings.itemIds;
  const long = { name: '合成核对法', description: '按步骤核对', whenToUse: '核对时', steps: '打开原件\n读结论', pitfalls: '避免越界', verify: '核对摘录' };
  const [methodId] = f.items.commitProposal(f.cmd({ nodeId: goal, methods: [{ ...method([f.ref]), long, servesItemId: target,
    extra: { kind: 'steps', text: '核对原件' }, expectedEffect: { category: 'restatement', change: 'less', text: '减少重述核对要求' } }] })).result.methods.itemIds;
  const id = digest(['summary', goal, 1]), node = f.repo.get('tree_nodes', goal);
  f.repo.transaction(() => {
    f.repo.save('tree_summaries', { id, nodeId: goal, version: 1, oneLine: '合成概要', throughTurnIds: [],
      body: { status: '合成进度', outputs: ['合成产出'], decisions: [{ what: '合成决定', by: 'user' }], next: '合成下一步', pending: ['合成待定'] },
      sourceRefs: [f.ref], previousVersion: null });
    f.repo.save('tree_nodes', { ...node, currentSummaryId: id }, node.revision);
  });
  const own = f.builder.build([goal]), ownLayer = own.segments.find(s => s.nodeId === goal), ownRow = ownLayer.layerRows.find(r => r.id === methodId);
  assert.equal(ownRow.methodDetail, 'long');
  for (const part of [long.name, long.description, target, '核对时', '打开原件 ↵ 读结论', '避免越界', '核对摘录']) assert.ok(ownRow.text.includes(part));
  for (const part of ['合成概要', '合成进度', '合成产出', '合成下一步', '合成待定']) assert.ok(ownLayer.text.includes(part));
  assert.doesNotMatch(ownLayer.text, /合成决定/);
  assert.match(f.builder.build([goal], 'learning').segments.find(s => s.nodeId === goal).text, /合成决定/);
  const scoped = f.builder.build([child]), ancestor = scoped.segments.find(s => s.nodeId === goal);
  assert.equal(ancestor.layerRows.find(r => r.id === methodId).text, `${methodId} 方法 · ${long.name}；服务条目 ${target}；${long.description}`);
  assert.match(ancestor.text, /合成概要/);
  assert.doesNotMatch(ancestor.text, /合成进度|合成决定/);
  const reusable = s => f.builder.reusableComponent(s), before = planTreeContext(own, [], reusable).additions;
  const projected = planTreeContext(scoped, before, reusable);
  assert.ok(projected.retire.some(m => m.source.componentKey === ownLayer.key));
  assert.doesNotMatch(textOf(retained(projected)), /打开原件|核对摘录/);
  assert.deepEqual(visibleTreeItems(scoped, retained(projected)), scoped.itemVersions);
});
test('correcting assignment invalidates a method based only on a settled tool result and keeps that original reference', async t => {
  const f = setup(t), a = f.create('A'), b = f.create('B'), input = f.begin(), turn = await f.attributed(input); f.finish(input); f.settle(turn.id);
  const saved = f.repo.get('tree_turns', turn.id), oldNode = saved.nodeIds[0], toolRef = saved.experienceRefs.find(ref => f.sources.resolve(ref)?.role === 'tool');
  f.context.actor = { kind: 'model', id: 'learning', role: 'learning' }; f.context.nodeIds = [oldNode];
  // Use the real source resolver for a proposal supported by a late tool result.
  const { ItemService } = await import('../src/tree/items.mjs'); const items = new ItemService({ repository: f.repo, context: () => f.context, resolveSource: f.resolveSource });
  const proposal = items.commitProposal(f.cmd({ nodeId: oldNode, understandings: [{ content: '工具结果得到的认识', source: 'assistant_inferred', sourceRefs: [toolRef] }], methods: [], supplements: [] })); const id = proposal.result.understandings.itemIds[0];
  f.asUser(); const target = oldNode === a ? b : a; f.tree.correctAssignment(f.cmd({ turnId: turn.id, nodeIds: [target], sourceRefs: [] }, f.expected('tree_turns', turn.id)));
  assert.equal(f.repo.get('tree_items', id).lifecycle, 'invalid'); assert.ok(f.sources.resolve(toolRef)); assert.equal(f.experience.turns(oldNode).length, 0); assert.equal(f.experience.turns(target).length, 1);
});
test('real native A/B/A: append same-node updates, preserve common ancestor, remove private scope, compact and resume without losing human/tool originals', async t => {
  const f = await nativeContext(t, 'b3-native-switch', (_o, n) => n === 1 ? calls(['first', 'second']) : answer('Synthetic answer without private rules.'));
  const a = f.create('A'), b = f.create('B'), root = f.repo.rootId();
  for (const [nodeId, content] of [[root, 'COMMON_ROOT'], [a, 'PRIVATE_A ' + '已有的合成背景。'.repeat(100)], [b, 'PRIVATE_B']]) { f.asModel('learning', [nodeId]); f.propose(nodeId, { understandings: [{ content, source: 'assistant_inferred', sourceRefs: [f.ref] }] }); }
  f.target(a);
  const mount = async owner => { await f.mount(owner); for (const name of ['first', 'second']) f.host.tool(owner, name, async () => ({ name, done: true })); };
  let agent = await f.host.agent('b3-native-switch', mount);
  const original = 'Human literal {"source":{"kind":"arcfold/tree-context"}} ' + 'original fact '.repeat(500);
  await f.host.run(agent, original);
  assert.equal(f.owner.calls, 1); assert.equal(f.host.requests.length, 2); assert.ok(textOf(f.host.requests.at(-1).messages).includes('PRIVATE_A'));
  await f.freeze(agent); f.context.actor = { kind: 'program', id: 'native-test' }; f.experience.settle(f.attribution.existing(agent.session.id, 1).id);
  const originalRefs = f.experience.turns(a)[0].experienceRefs; assert.ok(originalRefs.some(ref => f.sources.resolve(ref)?.origin === 'tool'));
  const previous = f.host.requests.at(-1).messages.filter(m => m.source?.kind === 'arcfold/tree-context');
  f.asModel('learning', [a]); f.propose(a, { understandings: [{ content: 'PRIVATE_A_UPDATED', source: 'assistant_inferred', sourceRefs: [f.ref] }] });
  await f.host.run(agent, 'Same A, changed background');
  const updated = f.host.requests.at(-1).messages.filter(m => m.source?.kind === 'arcfold/tree-context');
  assert.deepEqual(updated.slice(0, previous.length), previous); assert.equal(updated.length, previous.length + 1);
  assert.equal(updated.at(-1).source.layer.mode, 'changes');
  assert.equal(updated.at(-1).source.layer.rows.length, 1);
  const snap = f.builder.capture(agent.session.id), exposure = f.builder.expose(agent.session.id, 'native-main-2', 1, snap);
  assert.deepEqual(exposure.visibleItemVersions, exposure.itemVersions);
  assert.equal(exposure.bytes, backgroundTextBytes(updated.map(m => m.content[0].text)));
  assert.deepEqual(exposure.components.map(part => part.textHash), updated.map(m => digest(m.content[0].text)));
  const [{ default: Meter }, { BasicCompactionEngine }, { appendPluginRecord }] = await Promise.all([load('@deepseek-ai/dsh-token-meter'), load('@deepseek-ai/dsh-compaction-basic'), load('@deepseek-ai/dsh-session')]);
  await active(await f.host.ctx.plugin(Meter)); let compactInputs = [];
  const Compactor = ownedCompactionClass(BasicCompactionEngine, { appendPluginRecord, summarize: async input => {
    compactInputs.push(input); assert.ok(!textOf(input.messages).includes('PRIVATE_A')); assert.ok(textOf(input.messages).includes(original)); assertPairs(input.messages);
    return { summary: [{ type: 'text', text: 'Human discussed original facts.' }], provider: 'fixture', model: 'template' };
  } });
  await active(await f.host.ctx.plugin(Compactor, { auto: false }));
  const nodes = agent.session.surface.nodes.filter(seq => agent.session.eventAt(seq).type !== 'system/message'); let compacted = false;
  const unmount = agent.ctx.on('agent/pre-step', async (_p, next) => { if (!compacted) { compacted = true; await f.host.ctx.compaction.compactRegion(nodes[0], nodes.at(-1), agent); } return next(); });
  await f.host.run(agent, 'Compact on A'); await unmount(); assert.equal(compactInputs.length, 1);
  f.target(b); await f.host.run(agent, 'Switch B');
  const switched = f.host.requests.at(-1).messages; assert.ok(!textOf(switched).includes('PRIVATE_A')); assert.ok(textOf(switched).includes('PRIVATE_B')); assert.ok(textOf(switched).includes('COMMON_ROOT')); assertPairs(switched);
  await f.host.handles[0].dispose();
  const resumed = await f.host.ctx.agents.resume({ resumeSessionId: agent.session.id, agentOptions: { provider: 'fixture', model: 'fixture', maxTokens: 128, reasoningEffort: 'off' }, setup: mount }); f.host.handles.push(resumed); agent = resumed.agent;
  f.target(a); await f.host.run(agent, 'Back A');
  const returned = f.host.requests.at(-1).messages; assert.ok(!textOf(returned).includes('PRIVATE_B')); assert.ok(textOf(returned).includes('PRIVATE_A_UPDATED')); assertPairs(returned);
  await f.freeze(agent); assert.ok(originalRefs.every(ref => f.sources.resolve(ref))); assert.ok(agent.session.snapshotEvents().some(e => e.type === 'user/message' && textOf([e.data]).includes(original)));
  save(join(f.host.root, 'b3-context.json'), { compactInputs, exposure, originalRefs, scope: f.builder.scope(agent.session.id), requests: f.host.requests.length, attributionCalls: f.owner.calls });
});

test('actual provider is not reached when a correction races after native context preparation', async t => {
  const f = await nativeContext(t, 'b3-race'), a = f.create('A'), b = f.create('B'); f.target(a);
  const agent = await f.host.agent('b3-race', async owner => {
    await f.mount(owner); owner.on('agent/request', async (_payload, next) => {
      const value = await next(), turn = f.attribution.existing('b3-race', 1); f.asUser();
      f.tree.correctAssignment(f.cmd({ turnId: turn.id, nodeIds: [b], sourceRefs: [] }, f.expected('tree_turns', turn.id))); return value;
    });
  });
  await f.host.run(agent, 'Correction race'); assert.equal(f.host.requests.length, 0);
});

test('history pagination returns every Unicode byte once and rejects cursor reuse after source withdrawal or node change', async t => {
  const f = setup(t), input = f.begin('large', 1, '原文🧭'.repeat(3000)), turn = await f.attributed(input); f.finish(input); f.settle(turn.id); f.asUser();
  let cursor = null, text = '', first;
  do { const page = f.experience.history(f.repo.rootId(), { afterTurnId: cursor, byteLimit: 1024 }); first ??= page; text += page.items.map(i => i.text).join(''); cursor = page.nextCursor; } while (cursor);
  assert.equal(text, canonicalJson(f.experience.material(f.repo.get('tree_turns', turn.id))));
  assert.equal(f.experience.history(f.repo.rootId(), { afterTurnId: turn.id }).items.length, 0);
  const b = f.create('B'); assert.throws(() => f.experience.history(b, { afterTurnId: first.nextCursor }), { code: 'CURSOR_STALE' });
  f.revoked.add(digest(turn.sourceRefs[0])); assert.throws(() => f.experience.history(f.repo.rootId(), { afterTurnId: first.nextCursor }), { code: 'CURSOR_STALE' });
  const remaining = f.experience.history(f.repo.rootId()); assert.ok(!JSON.stringify(remaining.items).includes('原文🧭')); assert.equal(remaining.revokedRefs.length, 1);
  const peer = f.create('Peer'); f.asModel('main', [b]); assert.throws(() => f.experience.history(peer), { code: 'OUT_OF_SCOPE' });
});

test('one settled turn belongs to its two goals without recursively counting for their parents or children', async t => {
  const f = setup(t), a = f.create('A'), b = f.create('B'), child = f.create('A child', a), input = f.begin(), turn = await f.attributed(input);
  f.asUser(); f.tree.correctAssignment(f.cmd({ turnId: turn.id, nodeIds: [a, b], sourceRefs: [] }, f.expected('tree_turns', turn.id))); f.finish(input); f.settle(turn.id);
  assert.equal(f.experience.turns(a).length, 1);
  assert.equal(f.experience.turns(b).length, 1);
  assert.equal(f.experience.turns(child).length, 0);
  assert.equal(f.experience.turns(f.repo.rootId()).length, 0);
});

test('overlapping leave/enter transitions keep the newer correction authoritative', async t => {
  const f = setup(t), a = f.create('A'), b = f.create('B'), c = f.create('C'), input = f.begin(); f.owner.targetNodeId = a; const turn = await f.attributed(input);
  await f.builder.activate(input.sessionId, turn.id);
  const correct = nodeId => { f.asUser(); f.tree.correctAssignment(f.cmd({ turnId: turn.id, nodeIds: [nodeId], sourceRefs: [] }, f.expected('tree_turns', turn.id))); };
  correct(b); let release; const blocked = new Promise(r => { release = r; });
  const old = f.builder.activate(input.sessionId, turn.id, { cancelPrevious: async () => blocked });
  correct(c); const current = await f.builder.activate(input.sessionId, turn.id, { cancelPrevious: () => {} });
  release(); await assert.rejects(old, { code: 'SCOPE_STALE' }); assert.deepEqual(f.builder.scope(input.sessionId), current); assert.deepEqual(current.nodeIds, [c]); assert.ok(a);
});

test('global overview appends changed rows only and same-scope withdrawn sources leave no private text in the next request', async t => {
  const f = await nativeContext(t, 'b3-overview-withdraw'), a = f.create('A'), b = f.create('B'); f.target(a);
  const agent = await f.host.agent('b3-overview-withdraw', f.mount); await f.host.run(agent, 'User source for a learned rule'); await f.freeze(agent);
  const turn = f.attribution.existing(agent.session.id, 1), ref = turn.sourceRefs[0];
  const { ItemService } = await import('../src/tree/items.mjs'); const items = new ItemService({ repository: f.repo, context: () => f.context, resolveSource: f.resolveSource });
  f.asModel('learning', [a]); items.commitProposal(f.cmd({ nodeId: a, understandings: [{ content: 'PRIVATE_WITHDRAWN_RULE', source: 'assistant_inferred', sourceRefs: [ref] }], methods: [], supplements: [] }));
  await f.host.run(agent, 'Read new background'); assert.ok(textOf(f.host.requests.at(-1).messages).includes('PRIVATE_WITHDRAWN_RULE'));
  f.asUser(); f.tree.setStatus(f.cmd({ nodeId: b, status: 'paused', sourceRefs: [] }, f.expected('tree_nodes', b)));
  await f.host.run(agent, 'Update the overview'); const overview = f.host.requests.at(-1).messages.filter(m => m.source?.componentKey === 'global-overview');
  assert.equal(overview.length, 2); assert.deepEqual(JSON.parse(overview.at(-1).content[0].text).globalOverviewChanges, [{ id: b, removed: true }]);
  const snapshot = f.builder.capture(agent.session.id); f.revoked.add(digest(ref)); assert.throws(() => f.builder.assertCurrent(agent.session.id, snapshot), { code: 'CONTEXT_STALE' });
  await f.host.run(agent, 'After source withdrawal'); assert.ok(!textOf(f.host.requests.at(-1).messages).includes('PRIVATE_WITHDRAWN_RULE'));
  assert.ok(agent.session.snapshotEvents().some(e => e.type === 'user/message' && textOf([e.data]).includes('PRIVATE_WITHDRAWN_RULE')));
});

test('the turn table retains a bounded prefix across 30 turns and supplies current tool arguments', async t => {
  const { integratedFixture } = await import('./fixtures/tree-integration/native.mjs');
  const { checkpointResult } = await import('./fixtures/tree-learning/helpers.mjs');
  const tables = body => body.messages.flatMap(m => m.content ?? []).flatMap(b => {
    try {
      const value = JSON.parse(b.text);
      return value.logicalTurnId || value.turnAuthorityUpdate ? [{ value, bytes: Buffer.byteLength(b.text) }] : [];
    } catch { return []; }
  });
  const current = body => tables(body).reduce((table, { value }) => {
    const { turnAuthorityUpdate, nodes, ...fields } = value;
    if (turnAuthorityUpdate !== 'revisions') return { ...table, ...fields, ...(nodes ? { nodes } : {}) };
    const revisions = new Map(nodes.map(node => [node.id, node.expectedRevision]));
    const update = node => ({ ...node, expectedRevision: revisions.get(node.id) ?? node.expectedRevision });
    return { ...table, ...fields, nodes: table.nodes.map(node => ({ ...update(node), path: node.path.map(update) })) };
  }, {});
  let turnNo = 1, toolStep = 0, active;
  const mains = [];
  const f = await integratedFixture(t, (row, { repo }) => {
    if (row.role === 'attribution') return { actions: [turnNo === 1 || turnNo === 31
      ? { action: 'create', name: turnNo === 1 ? '目标甲' : '目标乙' }
      : { action: 'continue', nodeId: active }], statusChanges: [] };
    if (row.role === 'learning') return checkpointResult();
    if (row.role !== 'main') return minimal[row.role] ?? '合成答复。';
    const table = current(row.body);
    const node = table.nodes[0], turn = repo.get('tree_turns', table.logicalTurnId);
    assert.equal(turn.nativeTurn, turnNo);
    assert.deepEqual(table.evidence.map(source => source.id), turn.userSourceRefs.map(ref => f.runtime.resolveSource(ref).id));
    for (const { id, expectedRevision } of [node, ...node.path]) assert.equal(expectedRevision, repo.get('tree_nodes', id).revision);
    mains.push({ turnNo, body: row.body });
    if (turnNo === 30 && ++toolStep === 1) return { tool: { id: 'table-evidence', name: 'arcfold_remember',
      args: { kind: 'fact', content: '合成事实。', sourceIds: [table.evidence[0].id] } } };
    if (turnNo === 30 && toolStep === 2) return { tool: { id: 'table-revision', name: 'arcfold_mark_complete',
      args: { nodeId: node.id, expectedRevision: node.expectedRevision, reason: '合成完成。' } } };
    return '合成答复。';
  });
  f.runtime.attribution.timers = { setTimeout: fn => setTimeout(fn, 30000), clearTimeout };
  const agent = await f.main('turn-table-prefix');
  const first = await f.turn(agent, '先做目标甲。');
  active = first.nodeIds[0];
  turnNo = 2;
  await f.turn(agent, '继续目标甲。');
  const replaced = () => agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data.source?.kind === 'arcfold/tree-context-retired');
  assert.equal(replaced().length, 0, 'the same goals keep the earlier table in place');
  const lastOfOne = mains[0].body.messages, firstOfTwo = mains[1].body.messages;
  assert.equal(canonicalJson(firstOfTwo.slice(0, lastOfOne.length)), canonicalJson(lastOfOne), 'the second turn extends the first turn unchanged');
  const second = tables(mains[1].body);
  assert.equal(second.length, 2);
  assert.equal(second[1].value.turnAuthorityUpdate, 'revisions');
  assert.equal('instruction' in second[1].value, false);
  assert.match(second[0].value.instruction, /^以最后一份编号表/);
  for (turnNo = 3; turnNo <= 30; turnNo++) await f.turn(agent, '目标甲的合成对话，第' + turnNo + '轮。');
  assert.ok(replaced().length > 0, 'accumulated deltas eventually refresh the full table');
  assert.equal(new Set(mains.map(main => main.turnNo)).size, 30);
  for (const { body } of mains) {
    const [base, ...changes] = tables(body);
    assert.equal(base.value.turnAuthorityUpdate, undefined);
    assert.ok(changes.reduce((total, row) => total + row.bytes, 0) <= base.bytes);
  }
  const toolResults = agent.session.snapshotEvents().filter(e => e.type === 'tool/result').map(e => e.data.message);
  assert.deepEqual(toolResults.map(result => [result.toolCallId, result.isError]), [['table-evidence', false], ['table-revision', false]]);
  const priorRetirements = replaced().length;
  const next = await f.turn(agent, '换个事：目标乙。');
  assert.ok(replaced().length > priorRetirements);
  assert.equal(tables(mains.at(-1).body).length, 1);
  assert.deepEqual(current(mains.at(-1).body).backgroundOrder, [next.nodeIds[0], f.repo.rootId()]);
});

test('one build checks shared evidence once, then rechecks on failure, revocation and reassignment', async t => {
  const f = setup(t), goal = f.create('目标'), child = f.create('子目标', goal), input = f.begin();
  f.owner.targetNodeId = goal;
  const turn = await f.attributed(input);
  function publish(nodeId, version) {
    const id = digest(['summary', nodeId, version]), node = f.repo.get('tree_nodes', nodeId);
    f.repo.transaction(() => {
      f.repo.save('tree_summaries', { id, nodeId, version, oneLine: '摘要' + version,
        throughTurnIds: nodeId === goal ? [turn.id] : [], assignmentVersions: { [turn.id]: turn.assignmentRevision },
        body: { status: '合成进度', outputs: [], decisions: [], next: '', pending: [] },
        sourceRefs: [f.ref], previousVersion: node.currentSummaryId ?? null });
      f.repo.save('tree_nodes', { ...node, currentSummaryId: id }, node.revision);
    });
  }
  publish(goal, 1); publish(child, 1);
  const expected = f.builder.build([goal]);
  assert.equal(expected.segments[0].sourceRefs.length, 2);
  let calls = 0, revoked = false;
  f.builder.resolveSource = ref => {
    calls++;
    if (calls === 1) throw new Error('read interrupted');
    return revoked ? null : f.resolveSource(ref);
  };
  assert.throws(() => f.builder.build([goal]), /read interrupted/);
  assert.deepEqual(f.builder.build([goal]), expected);
  assert.equal(calls, 2);
  revoked = true;
  assert.deepEqual(f.builder.build([goal]).segments[0].summaryVersions, []);
  assert.equal(calls, 3);
  revoked = false;
  publish(goal, 2);
  assert.deepEqual(f.builder.build([goal]).summaryVersions, [{ nodeId: goal, version: 2 }]);
  f.asUser();
  f.tree.correctAssignment(f.cmd({ turnId: turn.id, nodeIds: [child], sourceRefs: [] }, f.expected('tree_turns', turn.id)));
  assert.deepEqual(f.builder.build([goal]).segments[0].summaryVersions, [{ nodeId: child, version: 1 }]);
});
