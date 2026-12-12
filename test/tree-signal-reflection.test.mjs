import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson, digest } from '../src/tree/contracts.mjs';
import { ItemService, validateHook } from '../src/tree/items.mjs';
import { modelView } from '../src/tree/model-view.mjs';
import { compilePrompt } from '../src/tree/prompts.mjs';
import { REFLECTION_PROTOCOL } from '../src/tree/reflection-prompt.mjs';
import { reflectionStage, SignalReflectionService } from '../src/tree/signal-reflection.mjs';
import { checkpointResult, learningFixture } from './fixtures/tree-learning/helpers.mjs';

const omitted = { attributions: [], fixes: [], notes: [] };
const attr = (signal, itemId = null, followed = null) => ({ signalId: signal.id, itemId, followed, reason: '合成归因' });
const fix = (signal, sourceId, op, itemId, detail = {}) =>
  ({ op, itemId, itemVersion: 1, signalIds: [signal.id], reason: '合成修正', sourceIds: [sourceId], detail });

test('the compiled reflection prompt specifies the write shapes and method-only hook limit', () => {
  const { text } = compilePrompt('verification', REFLECTION_PROTOCOL);
  const details = [...text.matchAll(/write (?:事实|理解)：(\{[^\n]+?\})/g)].map(match => JSON.parse(match[1]));
  assert.deepEqual(details.map(({ kind, source }) => [kind, source]),
    [['fact', 'user_expressed'], ['understanding', 'assistant_inferred']]);
  for (const detail of details) assert.deepEqual(Object.keys(detail), ['kind', 'nodeId', 'content', 'source']);
  assert.match(text, /write 方法：必填 kind（method）、nodeId、serves、extra。.*可选 short、long、sourceIds、expectedEffect/);
  assert.match(text, /harden：只有已经带入且内容正确的方法可以加钩子/);
  assert.match(text, /每个 message 最多 80 个 Unicode 字符/);
  const hook = { moment: 'user_message', conditions: [], action: 'add_context', message: '𠮷'.repeat(80) };
  assert.doesNotThrow(() => validateHook(hook));
  assert.throws(() => validateHook({ ...hook, message: hook.message + '字' }), { code: 'INVALID_FIELD' });
});

function setup(t) {
  const f = learningFixture(t), node = f.seedGoal('合成目标');
  const service = new SignalReflectionService({ repository: f.repo, experience: f.experience, contextBuilder: f.builder,
    jobs: f.jobs, modelConfig: f.config, learning: f.checkpoints });
  const items = new ItemService({ repository: f.repo, resolveSource: f.resolveSource, context: () => f.context });
  const claim = (nodeId, kind = 'understanding') => {
    f.asModel('learning', [nodeId]);
    const partition = kind === 'fact' ? 'facts' : 'understandings';
    return items.commitProposal(f.cmd({ nodeId, [partition]: [{ content: '合成原条目', source: 'user_expressed', sourceRefs: [f.ref] }] }))
      .result[partition].itemIds[0];
  };
  async function signal(category = 'intent_missed', goal = node, subjectId = goal) {
    const turn = await f.turn(goal, '合成用户原话。');
    const job = f.learning.enqueue(turn.id, goal), user = job.input.sources.find(source => source.role === 'user');
    const done = f.complete(job, checkpointResult({ signals: [{ type: category, sourceId: user.id, turnId: turn.id, subject: { kind: 'goal', id: subjectId } }] }));
    assert.equal(done.status, 'committed');
    return f.repo.list('tree_signals', row => row.turnId === turn.id)[0];
  }
  function commit(job, output) {
    f.jobs.prepare(job.id);
    f.jobs.submit(job.id);
    f.jobs.receive(job.id, { message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(output) }] },
      nativeLogRef: 'synthetic-reflection#1', eventsHash: digest(output) });
    assert.equal(f.jobs.validate(job.id).status, 'validated');
    return f.jobs.commit(job.id, (result, context) => service.applyResult(result, context));
  }
  // Supply a known historic appearance to exercise the item mutation path.
  // The native integration test independently records the appearance at the request boundary.
  service.appearances = () => ({ pathNodeIds: [node, f.repo.rootId()], exposureIds: [], visibleItemVersions: [],
    fullItemVersions: [], truncatedItemVersions: [], readItemVersions: [] });
  return { ...f, node, service, items, claim, signal, commit };
}

test('only a second negative signal for the same subject and label opens a reflection and adoption advances its cursor', async t => {
  const f = setup(t);
  await f.feedback(f.node, 'misread', '旧格式不能计数。');
  const first = await f.signal();
  await f.signal('should_have_asked');
  await f.signal('explicit_approval');
  const unrelated = await f.signal('intent_missed', f.node, f.repo.rootId());
  await f.signal('intent_missed', f.seedGoal('别的目标'));
  assert.equal(f.service.enqueue(f.node), null);
  const second = await f.signal();
  const job = f.service.enqueue(f.node);
  assert.deepEqual(job.input.signals.map(row => row.id), [first.id, second.id]);
  assert.equal(job.input.signals.length, 2);
  assert.equal(job.input.turns.length, 2);
  assert.match(canonicalJson(modelView(job.input)), /合成用户原话/);
  assert.doesNotMatch(canonicalJson(modelView(job.input)), /sourceRefs|"ref"|PRIVATE_PROGRAM|旧格式不能计数/);
  assert.equal(f.service.enqueue(f.node), null, 'A queued or running job already owns the batch');
  const result = f.commit(job, { ...omitted, attributions: job.input.signals.map(row => attr(row)) });
  assert.equal(result.status, 'committed');
  assert.deepEqual(f.repo.get('tree_nodes', f.node).reflectedThroughSignal, job.input.reflection.through);
  assert.equal(f.service.enqueue(f.node), null);
  const next = await f.signal();
  assert.equal(f.service.enqueue(f.node), null);
  const last = await f.signal();
  const later = f.service.enqueue(f.node);
  assert.deepEqual(later.input.signals.map(row => row.id), [next.id, last.id]);
  assert.notEqual(later.id, job.id);
  assert.ok(f.service.pending(f.repo.get('tree_nodes', f.node)).some(row => row.id === unrelated.id));
});

test('phase is computed from actual presence, version detail, historic goal record and action', () => {
  const item = { id: 'item', nodeId: 'goal' }, signal = { category: 'misread' };
  const empty = { pathNodeIds: ['goal'], visibleItemIds: [], fullItemIds: [], truncatedItemIds: [], readItemIds: [] };
  const classify = (fields = {}, followed = null, target = item, category = signal.category) =>
    reflectionStage({ signal: { category }, item: target, turn: { ...empty, ...fields }, followed });
  const full = { visibleItemIds: ['item'], fullItemIds: ['item'] };
  const partial = { visibleItemIds: ['item'], truncatedItemIds: ['item'] };
  assert.equal(classify({}, null, null), '学到');
  assert.equal(classify(full, false), '用上');
  assert.equal(classify(full, true), '学到');
  assert.equal(classify(partial, false), '带上');
  assert.equal(classify({ ...partial, readItemIds: ['item'] }, false), '用上');
  assert.equal(classify({}, null, { ...item, subsumed: true }), '带上');
  assert.equal(classify({ pathNodeIds: ['elsewhere'] }), '挂对');
  assert.equal(classify(full, false, item, 'misapplied'), '挂对');
  assert.equal(classify({ visibleItemIds: ['item'] }, true), null, 'Archived exposure with unknown excerpt length is unclassified');
});

test('original versions outside the current candidate cannot be repaired as that candidate', async t => {
  const f = setup(t), item = f.claim(f.node);
  f.service.appearances = () => ({ pathNodeIds: [f.node], exposureIds: ['historic-exposure'], visibleItemVersions: [{ itemId: item, version: 2 }],
    fullItemVersions: [{ itemId: item, version: 2 }], truncatedItemVersions: [], readItemVersions: [] });
  await f.signal(); await f.signal();
  const job = f.service.enqueue(f.node), [first] = job.input.signals;
  const result = f.commit(job, { ...omitted, attributions: [attr(first, item)],
    fixes: [fix(first, first.sourceId, 'rewrite', item, { content: '不能改写' })] }).resultRef;
  assert.equal(result.attributions[0].stage, null);
  assert.ok(result.rejected.some(row => row.code === 'REFLECTION_PHASE'));
  assert.equal(f.repo.get('tree_items', item).activeVersion, 1);
});

test('the same item is learned later for an earlier signal and omitted for a later signal', async t => {
  const f = setup(t);
  f.service.appearances = () => ({ pathNodeIds: [f.node], exposureIds: [], visibleItemVersions: [],
    fullItemVersions: [], truncatedItemVersions: [], readItemVersions: [] });
  await f.signal();
  const item = f.claim(f.node);
  await f.signal();
  const job = f.service.enqueue(f.node), [first, second] = job.input.signals;
  const { attributions, rejected, repaired } = f.commit(job, { ...omitted,
    attributions: [attr(first, item), attr(second, item)],
    fixes: [fix(first, first.sourceId, 'rewrite', item, { content: '不应改写事后才出现的条目' })] }).resultRef;
  assert.deepEqual(attributions.map(row => [row.stage, row.attributionStatus]), [['学到', '事后已学'], ['带上', undefined]]);
  assert.ok(attributions[0].firstWriteOrdinal > attributions[0].turnEndOrdinal);
  assert.deepEqual(repaired, []);
  assert.deepEqual(rejected.map(row => row.code), ['REFLECTION_LEARNED_LATER']);
  assert.equal(f.repo.get('tree_items', item).activeVersion, 1);
});

for (const op of ['write', 'rewrite', 'move', 'withdraw', 'mark_changed', 'restore']) {
  test(`a scoped ${op} repair persists the operation, phase, producer and original signal`, async t => {
    const f = setup(t), sibling = f.seedGoal('同一范围内的另一个目标'), root = f.repo.rootId();
    const item = op === 'write' ? null : f.claim(op === 'move' ? sibling : f.node, op === 'mark_changed' ? 'fact' : 'understanding');
    if (op === 'restore') {
      const keep = f.claim(root); f.asModel('consolidation', [f.node, root]);
      f.items.subsume(f.cmd({ itemId: item, version: 1, subsumedBy: keep, sourceRefs: [f.ref] },
        { ...f.expected('tree_items', item), ...f.expected('tree_items', keep) }));
    }
    const full = ['rewrite', 'withdraw', 'mark_changed'].includes(op);
    if (full) f.service.appearances = () => ({ pathNodeIds: [f.node, root], exposureIds: [], visibleItemVersions: [{ itemId: item, version: 1 }],
      fullItemVersions: [{ itemId: item, version: 1 }], truncatedItemVersions: [], readItemVersions: [] });
    await f.signal(); await f.signal();
    const job = f.service.enqueue(f.node), [first] = job.input.signals;
    const detail = {
      write: { kind: 'understanding', nodeId: f.node, source: 'assistant_inferred', content: '合成新条目' },
      rewrite: { content: '合成改写' }, move: { toNodeId: f.node },
    }[op] ?? {};
    const out = f.commit(job, { ...omitted, attributions: job.input.signals.map(row => attr(row, item, full ? true : null)),
      fixes: [fix(first, first.sourceId, op, item, detail)] });
    assert.equal(out.status, 'committed');
    assert.deepEqual(out.resultRef.rejected, []);
    const [repair] = f.repo.list('tree_repairs');
    const stored = f.repo.get('tree_items', repair.itemId);
    assert.equal(repair.type, op);
    assert.equal(repair.stage, { restore: '带上', move: '挂对' }[op] ?? '学到');
    assert.equal(repair.category, 'intent_missed');
    assert.deepEqual(repair.sourceSignalIds, [first.id]);
    assert.equal(repair.producerRole, 'learning');
    assert.equal(repair.evidenceRefs[0].sha256, f.repo.get('tree_signals', first.id).sourceRefs[0].sha256);
    assert.equal(stored.lifecycle, { withdraw: 'withdrawn', mark_changed: 'changed' }[op] ?? 'active');
    assert.equal(stored.nodeId, f.node);
    if (op === 'write') assert.equal(stored.producerRole, 'verification');
    if (op === 'rewrite') assert.equal(f.items.version(item, 2).content, detail.content);
    if (op === 'restore') assert.equal(stored.subsumedBy, null);
  });
}

test('after widening a scope, reflection can move it back even from a deeper sibling', async t => {
  const f = setup(t), root = f.repo.rootId(), origin = f.seedGoal('原先的事');
  const middle = f.seedGoal('其他分支', f.node), deep = f.seedGoal('其他分支下的工作', middle);
  const id = f.claim(origin), item = f.items.item(id);
  f.repo.transaction(() => f.repo.save('tree_items', { ...item, nodeId: root, originChain: [origin, root],
    scopePromotion: { fromNodeId: origin, toNodeId: root } }, item.revision));
  const mounted = [{ itemId: id, version: 1 }];
  f.service.appearances = () => ({ pathNodeIds: [root, f.node, middle, deep], exposureIds: [],
    visibleItemVersions: mounted, fullItemVersions: mounted, truncatedItemVersions: [], readItemVersions: [] });
  await f.signal('used_out_of_scope', deep); await f.signal('used_out_of_scope', deep);
  const job = f.service.enqueue(deep), [first] = job.input.signals;
  assert.ok(job.input.allowedIds.nodeIds.includes(origin));
  assert.equal(modelView(job.input).catalog.find(row => row.id === id).previousScopeNodeId, origin);
  const { resultRef } = f.commit(job, { ...omitted, attributions: job.input.signals.map(row => attr(row, id, false)),
    fixes: [fix(first, first.sourceId, 'move', id, { toNodeId: origin })] });
  assert.deepEqual(resultRef.rejected, []);
  assert.equal(f.items.item(id).nodeId, origin);
  assert.equal(f.items.item(id).validation, 'unverified');
});

test('a rejected repair leaves protected, unsupported and outside-scope targets intact and lets valid siblings commit', async t => {
  const f = setup(t), root = f.repo.rootId(), protectedId = f.claim(f.node), factId = f.claim(f.node, 'fact'), remoteId = f.claim(f.seedGoal('待挪目标'));
  f.asUser();
  f.items.confirm(f.cmd({ itemId: protectedId, version: 1 }, f.expected('tree_items', protectedId)));
  const protectedVersion = f.repo.get('tree_items', protectedId).activeVersion;
  const mounted = [{ itemId: protectedId, version: protectedVersion }, { itemId: factId, version: 1 }];
  f.service.appearances = () => ({ pathNodeIds: [f.node, root], exposureIds: [],
    visibleItemVersions: mounted, fullItemVersions: mounted, truncatedItemVersions: [], readItemVersions: [] });
  for (let i = 0; i < 5; i++) await f.signal();
  const job = f.service.enqueue(f.node), [p, fact, outside, wrong, fresh] = job.input.signals;
  const assistant = job.input.turns.find(row => row.turnId === fact.turnId).sources.find(row => row.role === 'assistant');
  const out = f.commit(job, {
    attributions: [attr(p, protectedId, true), attr(fact, factId, true), attr(outside, remoteId), attr(wrong, factId, true), attr(fresh)],
    fixes: [
      { ...fix(p, p.sourceId, 'withdraw', protectedId), itemVersion: protectedVersion }, fix(fact, assistant.id, 'mark_changed', factId),
      fix(outside, outside.sourceId, 'move', remoteId, { toNodeId: 'outside-the-tree' }),
      fix(wrong, wrong.sourceId, 'harden', factId, { hooks: [] }),
      fix(fresh, 'unknown-source', 'write', null), fix(fresh, fresh.sourceId, 'write', null,
        { kind: 'fact', nodeId: f.node, source: 'user_expressed', content: '有用户出处的新事实' }),
    ],
    notes: [{ itemId: protectedId, what: '请用户核对合成条目', sourceIds: [p.sourceId] }],
  }).resultRef;
  assert.deepEqual(out.rejected.map(row => row.code), ['USER_PROTECTED', 'REFLECTION_USER_SOURCE', 'OUT_OF_SCOPE', 'REFLECTION_PHASE', 'REFLECTION_SOURCE']);
  assert.equal(out.notes.length, 1);
  assert.equal(out.repaired.length, 1);
  assert.equal(f.repo.get('tree_items', protectedId).lifecycle, 'active');
  assert.equal(f.repo.get('tree_items', factId).lifecycle, 'active');
  assert.notEqual(f.repo.get('tree_items', remoteId).nodeId, f.node);
});

test('a changed unsent frozen candidate can be refrozen under its original key without creating a call', async t => {
  const f = setup(t), item = f.claim(f.node);
  await f.signal(); await f.signal();
  const job = f.service.enqueue(f.node);
  f.asUser(); f.items.confirm(f.cmd({ itemId: item, version: 1 }, f.expected('tree_items', item)));
  assert.throws(() => f.jobs.prepare(job.id), { code: 'JOB_STALE' });
  f.jobs.transition(job.id, 'stale', { error: { code: 'JOB_STALE' } });
  const next = f.service.enqueue(f.node);
  assert.equal(next.id, job.id);
  assert.notEqual(next.inputHash, job.inputHash);
  assert.equal(next.status, 'queued');
  assert.deepEqual(next.priorCheckpoints.map(row => row.inputHash), [job.inputHash]);
  assert.equal(f.repo.list('tree_invocations', row => row.jobId === job.id).length, 0);
});

test('two pieces of information in the same original message keep separate reflection histories', async t => {
  const f = setup(t);
  const original = await f.turn(f.node, '产出用中文。日期写全。');
  const first = f.learning.enqueue(original.id, f.node);
  assert.equal(f.complete(first, checkpointResult()).status, 'committed');
  f.checkpoints.signals.assessment = () => '共同基础';
  async function repeat(quote) {
    const turn = await f.turn(f.node, quote);
    const job = f.learning.enqueue(turn.id, f.node);
    const sourceId = job.input.turns.at(-1).sources.find(source => source.role === 'user').id;
    const originalSource = job.input.earlierSignalSources.find(source => source.text === '产出用中文。日期写全。');
    assert.ok(originalSource);
    const result = f.complete(job, checkpointResult({ signals: [{ type: 'restatement', sourceId, turnId: turn.id,
      subject: { kind: 'source', id: originalSource.id, quote } }] }));
    assert.equal(result.status, 'committed');
    assert.deepEqual(result.resultRef.rejected ?? [], []);
    return turn;
  }
  const one = await repeat('产出用中文。');
  await repeat('日期写全。');
  assert.equal(f.service.enqueue(f.node), null);
  const two = await repeat('产出用中文。');
  const reflection = f.service.enqueue(f.node);
  assert.deepEqual(reflection.input.signals.map(signal => signal.turnId), [one.id, two.id]);
  assert.ok(reflection.input.signals.every(signal => signal.subject.quote === '产出用中文。'));
});
