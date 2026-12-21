import test from 'node:test';
import assert from 'node:assert/strict';
import { integratedFixture } from './fixtures/tree-integration/native.mjs';
import { checkpointResult, emptyVerification } from './fixtures/tree-learning/helpers.mjs';
import { bootstrapFixture } from './fixtures/tree-integration/bootstrap.mjs';
import { ItemService } from '../src/tree/items.mjs';
import { historicalSupplement, method } from './fixtures/tree-domain/helpers.mjs';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import TokenMeter from '@deepseek-ai/dsh-token-meter';
import BasicCompaction from '@deepseek-ai/dsh-compaction-basic';
import { appendPluginRecord } from '@deepseek-ai/dsh-session';
import { ownedCompactionClass } from '../src/tree/host-context.mjs';
import { active } from './fixtures/tree-model/native.mjs';
import { inductionResult } from './fixtures/tree-model/contracts.mjs';
import { INDUCTION_PROTOCOL } from '../src/tree/induction-prompt.mjs';
import { digest } from '../src/tree/contracts.mjs';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { correctE01Assignment } from '../scripts/tree-experiment/e01-exercise.mjs';

const summary = () => ({ summary: { oneLine: '合成事项已整理', status: '合成测试已进行', outputs: [], decisions: [], next: '继续合成测试', pending: [] }, broaden: [], retrospect: { understandings: [], methods: [] } });

const answer = ({ role, input }) => {
  if (input?.outputProtocol === INDUCTION_PROTOCOL) return inductionResult(input);
  if (role === 'attribution') return { actions: [{ action: 'continue', nodeId: input.scope.nodeIds[0] }], statusChanges: [] };
  if (role === 'learning') return checkpointResult();
  if (role === 'verification') return emptyVerification();
  return '合成答复。';
};

test('E01 owner can remove a duplicate target and move the turn back through actual UI commands', async t => {
  let calls = 0;
  const f = await integratedFixture(t, row => {
    if (row.role === 'attribution') return { actions: [{ action: 'create', selected: true, name: calls++ ? '误建的步骤' : '原目标' }], statusChanges: [] };
    return answer(row);
  });
  // This test exercises UI recovery rather than the separate 12-second
  // attribution deadline; allow the shared full suite to finish its mock call.
  f.runtime.attribution.timers = { setTimeout: fn => setTimeout(fn, 30000), clearTimeout };
  const agent = await f.main('e01-correction-test');
  const first = await f.turn(agent, '我要开始原目标。');
  assert.notEqual(first.nodeIds[0], f.repo.rootId());
  const second = await f.turn(agent, '这是原目标的下一步。');
  const duplicate = second.nodeIds[0], evidence = { nodeIds: [first.nodeIds[0]], uiActions: [] };
  await correctE01Assignment(f, { ordinal: 2, goal: 0 }, agent, second, evidence);
  assert.deepEqual(f.repo.get('tree_turns', second.id).nodeIds, first.nodeIds);
  assert.equal(f.repo.get('tree_nodes', duplicate).deleted, true);
  assert.deepEqual(evidence.uiActions.map(action => action.kind), ['synthetic-owner-undo-created-node', 'synthetic-owner-corrects-assignment']);
  const next = await f.turn(agent, '纠正之后继续。');
  assert.equal(next.status, 'settled');
});
function addHooks(f, turn, hooks) {
  const items = new ItemService({ repository: f.repo, resolveSource: f.runtime.resolveSource, context: () => ({ actor: { kind: 'program', id: 'fixture' } }) });
  return items.commitLegacyProposal({ requestId: 'fixture-hooks-' + f.repo.meta().lastEventOrdinal, expected: {}, input: { nodeId: turn.nodeIds[0], understandings: [], supplements: [], methods: [{ ...method(turn.userSourceRefs), hooks }] } }).result;
}

test('a deleted target in a mixed old scope does not hide surviving leave hooks or block the next turn', async t => {
  let calls = 0, target;
  const f = await integratedFixture(t, row => {
    if (row.role !== 'attribution') return answer(row);
    calls++;
    if (calls === 1) return { actions: [{ action: 'create', selected: true, name: '原目标' }], statusChanges: [] };
    if (calls === 2) return { actions: [{ action: 'continue', nodeId: target }, { action: 'create', selected: true, name: '误建目标' }], statusChanges: [] };
    return { actions: [{ action: 'create', selected: true, name: '下一个目标' }], statusChanges: [] };
  });
  f.runtime.attribution.timers = { setTimeout: fn => setTimeout(fn, 30000), clearTimeout };
  const agent = await f.main('e01-mixed-scope-test');
  const first = await f.turn(agent, '我要开始原目标。'); target = first.nodeIds[0];
  assert.notEqual(target, f.repo.rootId());
  addHooks(f, first, [{ moment: 'node_leave', conditions: [], action: 'leave_note', message: '离开原目标的提醒' }]);
  const mixed = await f.turn(agent, '这是原目标的下一步。');
  const duplicate = mixed.createdNodeIds[0], evidence = { nodeIds: [target], uiActions: [] };
  await correctE01Assignment(f, { ordinal: 2, goal: 0 }, agent, mixed, evidence);
  assert.equal(f.repo.get('tree_nodes', duplicate).deleted, true);
  const next = await f.turn(agent, '进入另一个目标。');
  assert.equal(next.status, 'settled');
  assert.ok(f.repo.list('tree_hook_runs', run => run.result?.action === 'leave_note').length, 'Surviving target hooks still run');
});

test('B7 corrected mixed-source item reaches a bounded recheck owner', async t => {
  const f = await integratedFixture(t, (row, native) => {
    if (row.role === 'attribution') {
      const label = row.input.sources.filter(s => s.origin === 'user').at(-1).text.match(/目标([AB])/)[1];
      const node = native.repo.list('tree_nodes', n => n.name === '目标' + label)[0];
      return { actions: [node ? { action: 'switch', nodeId: node.id } : { action: 'create_child', selected: true, parentId: native.repo.rootId(), name: '目标' + label }], statusChanges: [] };
    }
    if (row.role === 'verification' && row.input.sourceRecheck) {
      const target = row.input.knownItems[0], sourceIds = row.input.sources.map(s => s.id);
      assert.ok(row.input.sources.every(s => !s.text.includes('只在工作日')));
      return { ...emptyVerification(), operations: [{ op: 'rewrite', targetId: target.id, targetVersion: target.version, stage: 'none',
        reason: '移走原文后，剩余证据仅明确周末可以处理。', evidence: sourceIds, detail: { replacement: { content: '用户周末也可以处理该事项。', source: 'user_expressed', sourceIds } } }] };
    }
    return answer(row);
  });
  const agent = await f.main('mixed-source-correction');
  const removed = await f.turn(agent, '目标A：只在工作日处理。');
  const retained = await f.turn(agent, '目标A：周末也可以处理。');
  const other = await f.turn(agent, '目标B：另一件独立事项。');
  const items = new ItemService({ repository: f.repo, resolveSource: f.runtime.resolveSource, context: () => ({ actor: { kind: 'program', id: 'mixed-source-fixture' } }) });
  const proposed = items.commitProposal({ requestId: 'mixed-source-fixture', expected: {}, input: {
    nodeId: retained.nodeIds[0], understandings: [{ content: '用户可以在工作日和周末处理该事项。', source: 'assistant_inferred', sourceRefs: [...removed.userSourceRefs, ...retained.userSourceRefs] }], methods: [], supplements: [],
  } }).result;
  assert.equal(proposed.understandings.status, 'applied');
  const itemId = proposed.understandings.itemIds[0];
  const originalVersion = f.repo.get('tree_item_versions', digest(['item_version', itemId, 1]));
  await f.turn(agent, '目标A：继续核对已有安排。');
  const corrected = await f.runtime.ui.dispatch('turn.correct', { requestId: 'mixed-source-correct', turnId: removed.id, nodeIds: other.nodeIds, expectedAssignmentRevision: 1 },
    { actor: { kind: 'user', id: f.repo.userId }, sessionId: agent.session.id, signal: new AbortController().signal });
  assert.equal(corrected.state, 'success');
  await f.runtime.idle();
  const intents = f.repo.list('tree_jobs', j => !j.role && j.kind === 'verification' && j.input.itemId === itemId);
  const owners = f.repo.list('tree_jobs', j => j.role === 'verification' && j.nodeIds.includes(retained.nodeIds[0]));
  t.diagnostic(JSON.stringify({ stale: f.repo.get('tree_items', itemId).stale, intents: intents.map(j => ({ id: j.id, status: j.status })), owners: owners.map(j => ({ id: j.id, status: j.status })) }));
  assert.equal(intents.length, 1);
  assert.equal(owners.length, 1, 'A mixed-source correction must reach a real verification owner, not remain a queued scheduling intent');
  assert.equal(owners[0].status, 'committed', JSON.stringify(owners[0].error));
  const item = f.repo.get('tree_items', itemId), currentVersion = f.repo.get('tree_item_versions', digest(['item_version', itemId, item.activeVersion]));
  assert.equal(item.stale, false); assert.equal(item.activeVersion, 2); assert.equal(item.validation, 'unverified');
  assert.equal(currentVersion.content, '用户周末也可以处理该事项。');
  assert.deepEqual(currentVersion.sourceRefs, retained.userSourceRefs);
  assert.deepEqual(f.repo.get('tree_item_versions', originalVersion.id), originalVersion, 'The original mixed provenance stays immutable');
  assert.ok(f.repo.list('tree_exposures', e => e.role === 'main' && e.itemVersions.some(v => v.itemId === itemId && v.version === 1)).every(e => e.revoked));
  const sourceExposure = f.repo.get('tree_exposures', item.sourceReview.exposureId);
  assert.equal(sourceExposure.role, 'verification'); assert.equal(sourceExposure.kind, 'source_recheck');
  assert.equal(f.repo.get('tree_invocations', sourceExposure.invocationId).inputHash, owners[0].inputHash);
  assert.equal(f.repo.list('tree_repairs', r => r.itemId === itemId).length, 0, 'Assignment correction alone is not a model error');
  assert.equal(f.runtime.ui.turnJobs(f.repo.get('tree_turns', removed.id)).filter(j => j.role === 'verification').length, 1);
  await f.runtime.idle();
  assert.equal(f.repo.list('tree_jobs', j => j.role === 'verification' && j.trigger.intentId === intents[0].id).length, 1, 'Scanning a completed intent cannot submit it again');
});

test('new tree real-chat route uses owned website accounting without creating a finite test allowance', async t => {
  const f = await bootstrapFixture(t, answer, { webOnly: true }), agent = await f.main('website-accounting');
  const turn = await f.turn(agent, '合成真实对话入口检查');
  assert.equal(turn.status, 'settled');
  assert.deepEqual(f.requests.map(r => r.role), ['attribution', 'main']);
  assert.ok(f.repo.list('tree_jobs').filter(j => j.role).every(j => j.status === 'committed'));
  const summary = f.ctx.arcfoldDeepSeekTransport.summary();
  assert.equal(summary.scope, 'web-unlimited');
  assert.equal(summary.ceilingMicroCny, null);
  assert.equal(summary.reservedMicroCny, 0);
  assert.equal(existsSync(join(f.privateRoot, 'test-ledger.sqlite')), false);
});

test('website main job records the actual selected model version when a native branch retains the previous default', async t => {
  const f = await bootstrapFixture(t, answer, { webOnly: true, webMainModel: 'deepseek-v4-pro' }), agent = await f.main('website-model-version');
  const pro = f.runtime.modelConfig('main', agent);
  const flash = f.runtime.modelConfig('main', agent, { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'max' });
  assert.equal(pro.model, 'deepseek-v4-pro'); assert.equal(pro.modelVersion, 'synthetic-pro-version');
  assert.equal(flash.model, 'deepseek-flash'); assert.equal(flash.modelVersion, f.runtime.modelConfig('learning').modelVersion);
  assert.notEqual(flash.modelVersion, pro.modelVersion); assert.notEqual(flash.priceVersion, pro.priceVersion);
  assert.equal(flash.reasoningEffort, 'max'); assert.equal(flash.budgetScope, 'web-unlimited');
  const turn = await f.turn(agent, '用Pro处理这条合成原话，后台继续使用Flash。');
  assert.equal(turn.status, 'settled');
  assert.deepEqual(f.requests.map(r => [r.role, r.body.model]), [['attribution', 'deepseek-flash'], ['main', 'deepseek-v4-pro']]);
  assert.ok(f.repo.list('tree_jobs', j => j.role).every(j => j.status === 'committed'));
  for (const request of f.requests) assert.ok([...f.runtime.tokenCounter.cache.values()].some(reading => reading.wireHash === digest(request.body)), 'Each actual Pro/Flash wire request was counted with its matching frozen encoder');
  assert.equal(f.repo.list('tree_jobs', j => j.role === 'main')[0].modelConfig.reasoningEffort, 'max');
});

test('G6 native overflow keeps the original without dispatch, then an authenticated branch choice resumes it exactly once', async t => {
  const f = await integratedFixture(t, answer, { requestTimeoutMs: 30000 });
  f.runtime.attribution.timers = { setTimeout: fn => setTimeout(fn, 60000), clearTimeout };
  const agent = await f.main('overflow-main'), root = f.repo.get('tree_nodes', f.repo.rootId());
  f.repo.transaction(() => { for (let n = 0; n < 2000; n++) f.repo.save('tree_nodes', { ...root, id: `overflow-${n}`, parentId: root.id, name: `事项${n}`, status: n % 2 ? 'paused' : 'active' }); });
  const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '请继续选定的事项，保留这条原话。' }] });
  agent.followup(message); await agent.whenIdle(); await f.runtime.idle();
  assert.equal(f.requests.length, 0); assert.equal(f.repo.list('tree_turns').length, 0);
  const context = { sessionId: agent.session.id, actor: { kind: 'user', id: f.repo.userId }, signal: new AbortController().signal };
  const current = await f.runtime.ui.dispatch('session.current', {}, context), pending = current.attribution.pending[0];
  assert.equal(current.attribution.count, 2001); assert.equal(pending.state, 'waiting'); assert.match(pending.text, /保留这条原话/);
  const payload = { nodeId: root.id, expectedTreeRevision: f.repo.meta().treeRevision, expectedSelectionRevision: 0, pendingId: pending.id };
  await assert.rejects(f.runtime.ui.dispatch('session.selectBranch', { ...payload, requestId: 'still-overflow' }, context), { code: 'CANDIDATE_CAPACITY' });
  assert.equal(f.requests.length, 0); assert.equal(f.runtime.attribution.selection(agent.session.id).revision, 0);
  const other = await f.main('other-overflow-chat'), otherContext = { ...context, sessionId: other.session.id };
  await assert.rejects(f.runtime.ui.dispatch('session.selectBranch', { ...payload, nodeId: 'overflow-0', requestId: 'foreign-pending' }, otherContext), { code: 'CONTINUATION_UNAVAILABLE' });
  const selected = { ...payload, nodeId: 'overflow-0', requestId: 'choose-and-continue' };
  const receipts = await Promise.all([f.runtime.ui.dispatch('session.selectBranch', selected, context), f.runtime.ui.dispatch('session.selectBranch', selected, context)]);
  assert.ok(receipts.some(r => r.state === 'success'));
  await agent.whenIdle(); await f.runtime.idle();
  assert.deepEqual(f.requests.map(r => r.role), ['attribution', 'main'], JSON.stringify(f.repo.meta().runtimeDiagnostics));
  const turn = f.repo.list('tree_turns', t => t.sessionId === agent.session.id)[0]; assert.equal(turn.status, 'settled'); assert.deepEqual(turn.nodeIds, ['overflow-0']);
  assert.equal(turn.userSourceRefs[0].messageId, message.id);
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'user/message' && e.data.id === message.id).length, 1);
  const attribution = f.repo.list('tree_jobs', j => j.role === 'attribution')[0]; assert.deepEqual(attribution.input.allowedIds.nodeIds, ['overflow-0']);
  const projection = f.runtime.builder.capture(agent.session.id).segments.find(s => s.key === 'global-overview'); assert.deepEqual(JSON.parse(projection.text).globalOverview.map(n => n.id), ['overflow-0']);
  assert.equal(f.runtime.attribution.capacity(agent.session.id).pending.length, 0); assert.equal(f.runtime.attribution.capacity(other.session.id).blocked, true);
  await f.runtime.ui.dispatch('session.selectBranch', selected, context); assert.equal(f.requests.length, 2);
  await assert.rejects(f.runtime.ui.dispatch('session.selectBranch', { ...selected, requestId: 'try-again', expectedTreeRevision: f.repo.meta().treeRevision, expectedSelectionRevision: 1 }, context), { code: 'CONTINUATION_UNAVAILABLE' });
  assert.equal(f.requests.length, 2);
});

for (const interrupted of [false, true]) test(`G6 cold restart preserves ${interrupted ? 'an uncertain continuation intent without replay' : 'an unsubmitted original for explicit continuation'}`, async t => {
  const first = await integratedFixture(t, answer, { evidenceName: 'overflow-before.json', requestTimeoutMs: 30000 }), agent = await first.main('overflow-restart'), root = first.repo.get('tree_nodes', first.repo.rootId());
  first.repo.transaction(() => { for (let n = 0; n < 2000; n++) first.repo.save('tree_nodes', { ...root, id: `restart-${n}`, parentId: root.id, name: `事项${n}` }); });
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '原话在重启后仍可核对。' }] })); await agent.whenIdle(); await first.runtime.idle();
  const pending = first.runtime.attribution.capacity(agent.session.id).pending[0], context = { sessionId: agent.session.id, actor: { kind: 'user', id: first.repo.userId }, signal: new AbortController().signal };
  const payload = { requestId: 'continue-after-restart', nodeId: 'restart-0', pendingId: pending.id, expectedTreeRevision: first.repo.meta().treeRevision, expectedSelectionRevision: 0 };
  if (interrupted) {
    agent.send = () => { throw new Error('Synthetic interruption after durable intent and before native append'); };
    await assert.rejects(first.runtime.ui.dispatch('session.selectBranch', payload, context), /Synthetic interruption/);
    assert.equal(first.runtime.attribution.capacity(agent.session.id).pending[0].state, 'dispatch_intent');
  }
  assert.equal(first.requests.length, 0); await first.shutdown();
  const second = await integratedFixture(t, answer, { root: first.root, evidenceName: 'overflow-after.json', requestTimeoutMs: 30000 });
  second.runtime.attribution.timers = { setTimeout: fn => setTimeout(fn, 60000), clearTimeout };
  await second.runtime.recover(); const resumed = await second.main('overflow-restart', async () => {}, true); await resumed.whenIdle(); await second.runtime.idle();
  assert.equal(second.requests.length, 0); assert.match(second.runtime.attribution.capacity(resumed.session.id).pending[0].text, /重启后/);
  if (interrupted) {
    assert.equal((await second.runtime.ui.dispatch('session.selectBranch', payload, context)).state, 'unknown');
    await assert.rejects(second.runtime.ui.dispatch('session.selectBranch', { ...payload, requestId: 'new-click', expectedSelectionRevision: 1 }, context), { code: 'CONTINUATION_UNAVAILABLE' });
    assert.equal(second.requests.length, 0);
  } else {
    assert.equal((await second.runtime.ui.dispatch('session.selectBranch', payload, context)).state, 'success');
    await resumed.whenIdle(); await second.runtime.idle();
    assert.deepEqual(second.requests.map(r => r.role), ['attribution', 'main']);
    assert.equal(second.repo.list('tree_turns')[0].status, 'settled');
    assert.equal(second.runtime.attribution.capacity(resumed.session.id).pending.length, 0);
  }
});

test('B7 E03 native cancellation releases admission and retains uncertain cost without learning or replay', async t => {
  let release, entered;
  const gate = new Promise(r => { release = r; }), dispatched = new Promise(r => { entered = r; });
  let hold = true;
  const f = await integratedFixture(t, async row => {
    if (row.role === 'main' && hold) { entered(); await gate; }
    return answer(row);
  });
  const agent = await f.main('cancel-main'), pending = f.turn(agent, '合成中途取消的委托。');
  await dispatched;
  agent.cancel({ kind: 'user', message: '合成用户明确取消' }, { keepInbox: false });
  hold = false; release();
  const cancelled = await pending;
  assert.equal(cancelled.status, 'interrupted');
  assert.equal(f.repo.list('tree_jobs', j => j.role === 'learning').length, 0);
  const uncertain = f.ledger.list().filter(r => r.status === 'unknown'); assert.equal(uncertain.length, 1);
  const reservation = uncertain[0].reservedMicroCny; assert.ok(reservation > 0);
  const later = await f.turn(agent, '这是取消之后新的合成委托。');
  assert.equal(later.status, 'settled');
  assert.deepEqual(f.requests.map(r => r.role), ['attribution', 'main', 'attribution', 'main']);
  assert.equal(f.ledger.get(uncertain[0].requestId).reservedMicroCny, reservation);
  assert.equal(f.repo.list('tree_jobs', j => j.role === 'learning').length, 0);
  assert.equal(f.runtime.mainAdmissions.size, 0);
});

test('B7 E04 restart cancels a known-unsent main intent and keeps original user evidence', async t => {
  const first = await integratedFixture(t, answer, { evidenceName: 'unsent-before-restart.json' }), submit = first.jobs.submit.bind(first.jobs);
  first.jobs.submit = id => { if (first.jobs.get(id).role === 'main') throw new Error('Synthetic stop before main submit'); return submit(id); };
  const agent = await first.main('unsent-main'), turn = await first.turn(agent, '这个合成委托尚未发送到主模型。');
  const job = first.repo.list('tree_jobs', j => j.role === 'main')[0]; assert.equal(job.status, 'prepared');
  assert.equal(first.requests.filter(r => r.role === 'main').length, 0);
  const refs = turn.userSourceRefs;
  await first.shutdown();
  const second = await integratedFixture(t, answer, { root: first.root, evidenceName: 'unsent-after-restart.json' });
  await second.transport.recover({ exclusive: true }); await second.runtime.recover(); await second.runtime.idle();
  assert.equal(second.jobs.get(job.id).status, 'cancelled'); assert.equal(second.jobs.get(job.id).error.code, 'UNSENT_RESTART');
  assert.equal(second.requests.length, 0); assert.deepEqual(second.repo.get('tree_turns', turn.id).userSourceRefs, refs);
  assert.ok(refs.every(ref => second.runtime.resolveSource(ref)?.origin === 'user'));
  const fresh = await second.main('new-after-unsent'); assert.equal((await second.turn(fresh, '这是重启后的新委托。')).status, 'settled');
  assert.deepEqual(second.requests.map(r => r.role), ['attribution', 'main']);
});

test('B7 E03 cancellation while waiting for admission removes the waiter and sends no attribution', async t => {
  let entered, release, hold = true;
  const dispatched = new Promise(r => { entered = r; }), gate = new Promise(r => { release = r; });
  const f = await integratedFixture(t, async row => { if (row.role === 'attribution' && hold) { entered(); await gate; } return answer(row); });
  const a = await f.main('admission-first'), b = await f.main('admission-cancelled');
  const first = f.turn(a, '第一个合成委托。'); await dispatched;
  b.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'NEVER_SEND_CANCELLED_INPUT' }] }));
  const deadline = Date.now() + 2000;
  while (!f.runtime.admissions.waiters.length && Date.now() < deadline) await new Promise(r => setTimeout(r, 1));
  assert.equal(f.runtime.admissions.waiters.length, 1);
  b.cancel({ kind: 'user', message: '取消排队中的合成输入' }, { keepInbox: false }); await b.whenIdle();
  const remainingSlots = f.runtime.requestSlots.active;
  hold = false; release(); await first;
  assert.equal(remainingSlots, 1); // the cancelled turn's settlement may itself queue, but owns no request slot
  assert.equal(JSON.stringify(f.requests).includes('NEVER_SEND_CANCELLED_INPUT'), false);
  const later = await f.turn(b, '排队取消后新的合成输入。'); assert.equal(later.status, 'settled');
  assert.equal(f.runtime.requestSlots.active, 0); assert.equal(f.runtime.admissions.active, 0);
});

test('B7 actual business/agent entry points select the separate tree, owned provider and no legacy writers', async t => {
  const f = await bootstrapFixture(t, answer), agent = await f.main('bootstrap-main');
  const turn = await f.turn(agent, '只使用合成资料验证新入口。');
  assert.equal(turn.status, 'settled', JSON.stringify({ jobs: f.repo.list('tree_jobs'), events: agent.session.snapshotEvents() }));
  assert.deepEqual(f.requests.map(r => r.role), ['attribution', 'main']);
  for (const service of ['arcfoldBridge', 'arcfoldMethods', 'arcfoldWork', 'arcfoldLearn']) assert.equal(f.ctx.get(service), undefined);
  assert.equal(existsSync(join(f.root, 'legacy.sqlite')), false);
  assert.equal(f.ctx.arcfoldTreeMode.enabled, true);
  const mainBody = JSON.stringify(f.requests.find(r => r.role === 'main').body);
  assert.ok(mainBody.includes('evidence') && mainBody.includes('expectedRevision'));
});

test('B7 actual root filesystem, shell, compaction and working-directory providers compose without legacy writers', async t => {
  const f = await bootstrapFixture(t, answer, { nativeHost: true });
  for (const name of ['fs', 'shell', 'compaction', 'workingDirectory', 'arcfoldTreeRuntime']) assert.ok(f.ctx.get(name), name);
  for (const name of ['arcfoldBridge', 'arcfoldLearning', 'arcfoldPreparation', 'goalRoundDriver']) assert.equal(f.ctx.get(name), undefined, name);
  assert.equal(f.ctx.fs.constructor.name, 'ProtectedFileSystem');
  assert.equal(f.ctx.shell.constructor.name, 'ProtectedBash');
  assert.equal(f.ctx.compaction.constructor.name, 'MainCompaction');
  assert.equal(f.ctx.workingDirectory.defaultDirectory, f.workspace);
  assert.equal(f.requests.length, 0); assert.equal(existsSync(join(f.root, 'legacy.sqlite')), false);
});

test('B7 native tool before/after hooks deny bodies and retain admitted context inside the same turn', async t => {
  let mode = 'seed', bodies = 0, mainSteps = 0;
  const f = await integratedFixture(t, row => {
    if (row.role !== 'main') return answer(row);
    if (mode === 'seed') return '先建立真实来源。';
    return ++mainSteps === 1 ? { tool: { id: 'native-synthetic-call', name: 'synthetic_action', args: {} } } : '已按实际结果停止。';
  });
  const agent = await f.main('hook-tools', async ctx => ctx.tools.register(defineTool({ name: 'synthetic_action', description: 'Synthetic body counter', parameters: {},
    output: { schema: { type: 'json' }, render: () => [{ type: 'text', text: 'completed' }] }, execute: () => { bodies++; return { ok: true }; } })));
  const seed = await f.turn(agent, '合成工具的前置检查。');
  addHooks(f, seed, [{ moment: 'before_tool', conditions: [{ field: 'toolName', op: 'equals', value: 'synthetic_action' }], action: 'block', message: '这次合成操作必须阻止' }]);
  mode = 'blocked'; const blocked = await f.turn(agent, '尝试受禁止的合成操作。');
  assert.equal(bodies, 0); assert.equal(blocked.status, 'settled');
  const result = agent.session.snapshotEvents().find(e => e.type === 'tool/result' && e.data.message.toolCallId === 'native-synthetic-call');
  assert.equal(result.data.message.isError, true);
  assert.ok(f.repo.list('tree_hook_runs', r => r.logicalTurnId === blocked.logicalTurnId && r.result.action === 'block').length);
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'turn/start').length, 2);
});

test('B7 five native stop checks merge into one steer, then stop at the second consecutive failure', async t => {
  const f = await integratedFixture(t, answer), agent = await f.main('native-hook-stop');
  const seed = await f.turn(agent, '合成同轮补做规则的来源。');
  addHooks(f, seed, Array.from({ length: 5 }, (_, n) => ({ moment: 'turn_end', conditions: [], action: 'continue', message: `补做合成项${n + 1}` })));
  const before = f.requests.length, turn = await f.turn(agent, '本轮检查没有补做。');
  const requests = f.requests.slice(before);
  assert.deepEqual(requests.map(r => r.role), ['attribution', 'main', 'main']);
  assert.equal(turn.status, 'settled');
  const continuations = Object.values(f.repo.meta().hookContinuations).filter(c => f.repo.get('tree_hook_runs', c.runIds[0]).logicalTurnId === turn.logicalTurnId);
  assert.equal(continuations.length, 1); assert.equal(continuations[0].runIds.length, 5);
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'turn/start').length, 2);
});

test('B7 E01/E05 thirty logical turns, three goals, two native sessions and real compaction preserve current owned scope', async t => {
  const f = await integratedFixture(t, (row, native) => {
    if (row.role === 'attribution') {
      const label = row.input.sources.filter(s => s.origin === 'user').at(-1).text.match(/事项([ABC])/)[1];
      const node = native.repo.list('tree_nodes', n => n.name === '事项' + label)[0];
      return { actions: [node ? { action: 'switch', nodeId: node.id } : { action: 'create_child', selected: true, parentId: native.repo.rootId(), name: '事项' + label }], statusChanges: [] };
    }
    if (row.role === 'learning') {
      const nodeId = row.input.scope.nodeId, label = native.repo.get('tree_nodes', nodeId).name.at(-1);
      if (row.input.catalog.some(item => item.kind === 'understanding' && item.nodeId === nodeId)) return checkpointResult();
      const user = row.input.turns[0].sources.find(source => source.role === 'user');
      return checkpointResult({ understandings: [{ nodeId, content: 'SCOPE_PRIVATE_' + label + '：合成目标理解',
        source: 'assistant_inferred', sourceIds: [user.id] }] });
    }
    if (row.role === 'verification') return emptyVerification();
    if (row.role === 'consolidation') return row.input.outputProtocol === INDUCTION_PROTOCOL ? inductionResult(row.input) : summary();
    return '已收到这条合成信息。';
  }, { historicalScheduler: true });
  const first = await f.main('scope-main-one'), second = await f.main('scope-main-two');
  const rootId = f.repo.rootId(), retiredDirective = '合成旧补充指令哨兵';
  const opening = await f.turn(first, '事项A：我纠正之前的要求，合成材料' + '原文保留。'.repeat(80));
  const supplementId = historicalSupplement(f.repo, rootId, opening.userSourceRefs, { situation: '合成', action: retiredDirective, basis: '', notApplicable: '' });
  for (let n = 1; n < 3; n++) await f.turn(first, `事项${'ABC'[n]}：我纠正之前的要求，合成材料${'原文保留。'.repeat(80)}`);
  for (let n = 3; n < 29; n += 2) await Promise.all([
    f.turn(first, `事项${'ABC'[n % 3]}：第${n + 1}条合成材料，仍在进行。`),
    f.turn(second, `事项${'ABC'[(n + 1) % 3]}：第${n + 2}条合成材料，仍在进行。`),
  ]);
  await f.turn(second, '事项C：第30条合成材料，仍在进行。');
  assert.equal(f.repo.list('tree_turns', r => r.status === 'settled').length, 30, JSON.stringify(f.repo.meta().runtimeDiagnostics));
  assert.equal(f.repo.list('tree_nodes').length, 4);
  const checkpoints = f.repo.list('tree_jobs', j => j.role === 'learning' && j.status === 'committed');
  assert.ok(checkpoints.length > 0 && checkpoints.length < 30);
  assert.equal(f.requests.filter(r => r.role === 'attribution').length, 30);
  assert.equal(f.requests.filter(r => r.role === 'main').length, 30);
  assert.equal(f.repo.list('tree_jobs', j => j.role === 'improvement').length, 0);
  assert.equal(f.repo.get('tree_items', supplementId).lifecycle, 'active');
  const learningAndVerification = f.requests.filter(r => ['learning', 'verification'].includes(r.role));
  assert.ok(learningAndVerification.some(r => r.role === 'learning'));
  for (const row of learningAndVerification) {
    const text = JSON.stringify(row.body.messages);
    assert.ok(!text.includes(retiredDirective) && !text.includes(supplementId));
  }
  for (const row of f.requests.filter(r => r.role === 'main')) {
    const text = JSON.stringify(row.body.messages), segments = row.body.messages.flatMap(m => m.content ?? []).flatMap(b => {
      if (b.type !== 'text') return []; try { return [JSON.parse(b.text)]; } catch { return []; }
    });
    const current = segments.findLast(s => s.logicalTurnId)?.nodes[0].id;
    assert.ok(current); const label = f.repo.get('tree_nodes', current).name.at(-1);
    for (const other of 'ABC') if (other !== label) assert.equal(text.includes('SCOPE_PRIVATE_' + other), false, `Brother ${other} leaked into ${label}`);
  }
  await active(await f.ctx.plugin(TokenMeter));
  const Compactor = ownedCompactionClass(BasicCompaction, { appendPluginRecord, summarize: (input, agent, signal) => f.runtime.summarizeNative(input, agent, signal) });
  await active(await f.ctx.plugin(Compactor, { retainTokens: 256 }));
  const compacted = await f.ctx.compaction.compactNow(first, new AbortController().signal, 'synthetic-b7-compaction');
  assert.ok(compacted);
  const compaction = f.repo.list('tree_jobs', j => j.trigger?.nativeCompaction)[0];
  assert.equal(compaction.status, 'committed');
  assert.equal(JSON.stringify(compaction.input).includes('SCOPE_PRIVATE_'), false);
  await f.turn(first, '事项A：压缩后回到A。');
  const last = JSON.stringify(f.requests.filter(r => r.role === 'main').at(-1).body);
  assert.equal(last.includes('SCOPE_PRIVATE_B'), false); assert.equal(last.includes('SCOPE_PRIVATE_C'), false); assert.ok(last.includes('SCOPE_PRIVATE_A'));
  for (const row of f.requests) assert.ok([...f.runtime.tokenCounter.cache.values()].some(reading => reading.wireHash === digest(row.body) && reading.tokens <= 128000), 'Every actual wire body has an exact offline measurement');
});

test('native compaction finishes while a learning checkpoint still owns the same goal', async t => {
  const f = await integratedFixture(t, row => row.input?.nativeCompaction ? summary() : answer(row));
  const agent = await f.main('independent-native-compaction');
  const first = await f.turn(agent, '压缩前的合成经历。' + '合成原文。'.repeat(128));
  await f.turn(agent, '另一条原话。' + '模拟文本。'.repeat(64));
  await active(await f.ctx.plugin(TokenMeter));
  const Compactor = ownedCompactionClass(BasicCompaction, { appendPluginRecord, summarize: (input, owner, signal) => f.runtime.summarizeNative(input, owner, signal) });
  await active(await f.ctx.plugin(Compactor, { retainTokens: 128 }));
  const queued = f.runtime.learning.requestCompaction(first.nodeIds[0]);
  f.jobs.prepare(queued.id);
  const run = f.runtime.owner.run.bind(f.runtime.owner);
  let resume;
  const gate = new Promise(resolve => { resume = resolve; });
  f.runtime.owner.run = async id => {
    if (id === queued.id) await gate;
    return run(id);
  };
  try {
    assert.ok(await f.ctx.compaction.compactNow(agent, AbortSignal.timeout(10000), 'synthetic-independent-compaction'));
    assert.equal(f.repo.list('tree_jobs', job => job.trigger?.nativeCompaction)[0].status, 'committed');
    assert.equal(f.jobs.get(queued.id).status, 'prepared');
  } finally { resume(); }
  await f.runtime.idle();
  assert.equal(f.jobs.get(queued.id).status, 'committed');
});

test('B7 E06 official full-request tokenizer measures actual 127K and 129K requests', async t => {
  const f = await integratedFixture(t, answer), counter = f.runtime.tokenCounter;
  const options = n => ({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off', maxTokens: 8192,
    messages: [{ role: 'system', content: [{ type: 'text', text: '固定合成系统要求。' }] }, { role: 'user', content: [{ type: 'text', text: 'a '.repeat(n) }] }],
    tools: [{ name: 'synthetic_read', description: '合成工具的完整说明', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } }] });
  const base = await counter.prepare(options(100));
  for (const target of [127000, 129000]) {
    const input = options(target - base.tokens + 100), reading = await counter.prepare(input); assert.equal(reading.tokens, target);
  }
  assert.equal(f.requests.length, 0); assert.equal(f.ledger.list().length, 0);
});

test('B7 native user input settles immediately and two turns learn together at a checkpoint', async t => {
  const f = await integratedFixture(t, ({ role, input }) => {
    if (role === 'attribution') return { actions: [{ action: 'continue', nodeId: input.scope.nodeIds[0] }], statusChanges: [] };
    if (role === 'learning') return checkpointResult();
    if (role === 'verification') return emptyVerification();
    return '这是完整装配入口的固定合成回答。';
  });
  const agent = await f.main('integrated-main');
  const turn = await f.turn(agent, '这是第一条合成委托。');
  assert.equal(turn?.status, 'settled', JSON.stringify({ jobs: f.repo.list('tree_jobs').map(j => ({ role: j.role, status: j.status, error: j.error })), events: agent.session.snapshotEvents().filter(e => ['turn/end','assistant/attempt'].includes(e.type)), diagnostics: f.repo.meta().runtimeDiagnostics }));
  assert.deepEqual(f.requests.map(r => r.role), ['attribution', 'main']);
  assert.equal(f.repo.list('tree_exposures').length, 1);
  assert.equal(f.repo.list('tree_jobs', j => j.role === 'main')[0].status, 'committed');
  assert.equal(f.repo.list('tree_jobs', j => j.role === 'learning').length, 0);
  assert.equal(agent.session.snapshotEvents().filter(e => e.type === 'turn/start').length, 1);
  assert.equal(f.repo.list('tree_snapshots', s => s.logicalTurnId === turn.id).length, 1);
  assert.deepEqual(f.requests.find(r => r.role === 'main').body.tools.map(tool => tool.name).sort(), [
    'arcfold_mark_complete', 'arcfold_read_history', 'arcfold_read_item', 'arcfold_read_method', 'arcfold_remember', 'arcfold_request_script', 'arcfold_revise', 'arcfold_run_method_script',
  ]);
  const again = await f.turn(agent, '继续同一个合成委托。');
  assert.equal(again.nativeTurn, 2); assert.equal(f.requests.length, 4);
  f.runtime.learning.requestCompaction(turn.nodeIds[0]);
  await f.runtime.idle();
  const [learning] = f.repo.list('tree_jobs', j => j.role === 'learning');
  assert.equal(learning.status, 'committed', JSON.stringify(learning.error));
  assert.deepEqual(learning.input.turns.map(row => row.turnId), [turn.id, again.id]);
  assert.deepEqual(f.requests.map(row => row.role), ['attribution', 'main', 'attribution', 'main', 'learning']);
});
