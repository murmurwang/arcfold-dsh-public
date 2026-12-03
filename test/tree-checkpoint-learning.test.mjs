import test from 'node:test';
import assert from 'node:assert/strict';
import { CheckpointLearningService, LEARNING_CHECKPOINT_TURNS } from '../src/tree/checkpoint-learning.mjs';
import { CHECKPOINT_LEARNING, checkpointLearningPrompt } from '../src/tree/checkpoint-prompt.mjs';
import { TreeRuntime } from '../src/tree/runtime.mjs';
import { EpisodeSignals } from '../src/tree/signals.mjs';
import { modelView } from '../src/tree/model-view.mjs';
import { canonicalJson, digest } from '../src/tree/contracts.mjs';
import { setup } from './fixtures/tree-context/helpers.mjs';
import { integratedFixture } from './fixtures/tree-integration/native.mjs';
import { minimal } from './fixtures/tree-model/contracts.mjs';
import { checkpointResult } from './fixtures/tree-learning/helpers.mjs';

function learningFixture(t, overrides = {}) {
  const f = setup(t), root = f.repo.rootId(), signals = new EpisodeSignals({ repository: f.repo, resolveSource: f.resolveSource, experience: f.experience });
  const reading = new CheckpointLearningService({ repository: f.repo, contextBuilder: f.builder, experience: f.experience, jobs: f.jobs, signals,
    modelConfig: () => ({ ...f.config(), ...overrides }) });
  let nativeTurn = 0;
  async function settle(text = '以后沿用这个合成做法。', nodeId = root) {
    const input = f.begin('checkpoint', ++nativeTurn, text);
    f.owner.targetNodeId = nodeId;
    const turn = await f.attributed(input);
    f.finish(input);
    const receipt = f.settle(turn.id);
    assert.deepEqual(receipt.result.learningIntents, []);
    return f.repo.get('tree_turns', turn.id);
  }
  function receive(job, raw) {
    f.jobs.prepare(job.id); f.jobs.submit(job.id);
    f.jobs.receive(job.id, { message: { role: 'assistant', content: [{ type: 'text', text: raw }] },
      nativeLogRef: 'synthetic-checkpoint#1', eventsHash: digest(raw) });
  }
  function validated(job, result) {
    receive(job, JSON.stringify(result));
    return f.jobs.validate(job.id);
  }
  const apply = job => f.jobs.commit(job.id, (result, context) => reading.applyResult(result, context));
  return { ...f, root, reading, settle, receive, validated, apply };
}

test('a checkpoint freezes completed turns and applies signals, linked items and summary with one watermark', async t => {
  const f = learningFixture(t), first = await f.settle(), second = await f.settle('第二条合成经历。');
  const job = f.reading.enqueue(f.root, 'node_leave');
  assert.equal(job.input.outputProtocol, CHECKPOINT_LEARNING);
  assert.equal(job.prompt.version, 'arcfold.tree.learning/7.6.0');
  assert.equal(job.prompt.text.split('\n')[0], job.prompt.version);
  assert.ok(job.prompt.text.includes('适用多宽，按他的意思在多数情况下成不成立来定，不只看原话说的是哪一件事。多数情况成立、但有例外的，写明"通常这样"和已知的例外。每条要单独读得懂：写明说的是哪个对象的哪一部分；原话提到的文档、文章、例子写出名字，不改成泛称；一个对象分成几条时，每条写出它是整体的哪一部分。'));
  assert.ok(job.prompt.text.includes('按第二步判断的适用范围选：多数情况在更大的事上也成立的，挂到那件事；只属于这一件的，挂在当前这件事；判断不了的，挂在当前这件事。挂宽以后用错了场合，由反思往回收。'));
  assert.match(job.prompt.text, /先逐点分辨用户定下的要求和这次要推进的动作[^\n]+\n分三类：/);
  assert.deepEqual(job.input.turns.map(turn => turn.turnId), [first.id, second.id]);
  assert.equal(job.id, digest(['model_job', 'learning', digest(['checkpoint-learning', f.root, second.id])]));
  const third = await f.settle('排队以后的原话。');
  assert.equal(f.reading.enqueue(f.root, 'leave_timeout'), null);
  assert.deepEqual(f.jobs.get(job.id).input.turns.map(turn => turn.turnId), [first.id, second.id]);
  const visible = modelView(job.input);
  assert.doesNotMatch(canonicalJson(visible), /排队以后|sourceRefs|"ref"|"allowedIds"/);
  const user = job.input.turns[0].sources.find(s => s.role === 'user'), sourceIds = [user.id];
  const output = checkpointResult({ signals: [{ type: 'intent_missed', sourceId: user.id, turnId: first.id, subject: { kind: 'goal', id: f.root } }],
    facts: [{ content: '合成事实', source: 'user_expressed', nodeId: f.root, sourceIds }],
    understandings: [{ content: '合成理解', source: 'user_expressed', nodeId: f.root, sourceIds }],
    methods: [{ serves: 'u0', extra: { kind: 'steps', text: '合成步骤' },
      short: { situation: '需要核对时', action: '比较原件', notApplicable: '' }, long: null, nodeId: f.root, sourceIds }] });
  assert.equal(f.validated(job, output).status, 'validated');
  const done = f.apply(job);
  assert.equal(done.status, 'committed');
  const [itemId] = done.resultRef.methods.itemIds;
  assert.equal(f.repo.get('tree_methods', digest(['method', itemId, 1])).servesItemId, done.resultRef.understandings.itemIds[0]);
  assert.equal(f.repo.list('tree_signals', signal => signal.turnId === first.id).length, 1);
  assert.equal(f.repo.get('tree_nodes', f.root).learnedThroughTurnId, second.id);
  assert.deepEqual(f.repo.get('tree_summaries', done.resultRef.summaryId).throughTurnIds, [first.id, second.id]);
  assert.deepEqual(f.reading.pendingTurns(f.root).map(turn => turn.id), [third.id]);
  assert.deepEqual(f.repo.list('tree_learning_sessions'), []);
});

test('a rejected domain write does not stop signals and rejects a dependent method', async t => {
  const f = learningFixture(t), turn = await f.settle(), job = f.reading.enqueue(f.root, 'node_complete');
  const user = job.input.turns[0].sources.find(s => s.role === 'user');
  const sourceIds = [user.id], output = checkpointResult({
    signals: [{ type: 'intent_missed', sourceId: user.id, turnId: turn.id, subject: { kind: 'goal', id: f.root } }],
    facts: [{ content: ' ', source: 'user_expressed', nodeId: f.root, sourceIds }],
    methods: [{ serves: 'f0', extra: { kind: 'steps', text: '合成步骤' },
      short: { situation: '核对时', action: '比较原件', notApplicable: '' }, long: null, nodeId: f.root, sourceIds }],
  });
  assert.equal(f.validated(job, output).status, 'validated');
  const applied = f.apply(job);
  assert.equal(applied.status, 'committed');
  assert.equal(f.repo.list('tree_items').length, 0);
  assert.equal(f.repo.list('tree_signals').length, 1);
  assert.equal(f.repo.get('tree_nodes', f.root).learnedThroughTurnId, turn.id);
  assert.deepEqual(applied.resultRef.rejected.map(row => [row.item, row.code]),
    [['facts[0]', 'INVALID_FIELD'], ['methods[0]', 'METHOD_TARGET_INVALID']]);
});

test('checkpoint saves valid rows and rejects a bad short method and all signals for an over-labelled message', async t => {
  const f = learningFixture(t), first = await f.settle(), second = await f.settle();
  const job = f.reading.enqueue(f.root, 'node_leave');
  const [user, other] = job.input.turns.map(turn => turn.sources.find(source => source.role === 'user').id);
  const item = { nodeId: f.root, sourceIds: [other] };
  const method = { ...item, serves: 'u0', extra: { kind: 'steps', text: '合成步骤' },
    short: { situation: '核对时', action: '比较原件', notApplicable: '' }, long: null };
  const output = checkpointResult({
    signals: [...['intent_missed', 'should_have_asked', 'unnecessary_question'].map(type => ({ type, sourceId: user, turnId: first.id, subject: { kind: 'goal', id: f.root } })),
      { type: 'explicit_approval', sourceId: other, turnId: second.id, subject: { kind: 'goal', id: f.root } }],
    understandings: [{ ...item, content: '合成理解。', source: 'user_expressed' }],
    methods: [{ ...method, short: { ...method.short, action: '字'.repeat(201) } }, method],
  });
  assert.equal(f.validated(job, output).status, 'validated');
  const applied = f.apply(job);
  assert.equal(applied.status, 'committed');
  assert.deepEqual(f.repo.list('tree_signals').map(signal => [signal.turnId, signal.category]), [[second.id, 'explicit_approval']]);
  assert.equal(applied.resultRef.methods.itemIds.length, 1);
  assert.equal(applied.resultRef.understandings.itemIds.length, 1);
  assert.deepEqual(applied.resultRef.rejected.map(row => [row.item, row.code]),
    [['signals[0]', 'SIGNAL_LIMIT'], ['methods[0]', 'INVALID_OUTPUT']]);
  assert.equal(f.repo.get('tree_nodes', f.root).learnedThroughTurnId, second.id);
});

for (const failure of ['malformed', 'stale']) {
  test(`a known ${failure} output gets one retry of the original checkpoint`, async t => {
    const f = learningFixture(t), first = await f.settle();
    const job = f.reading.enqueue(f.root, 'node_leave');
    f.receive(job, failure === 'malformed' ? '{' : JSON.stringify(checkpointResult()));
    if (failure === 'stale') f.repo.transaction(() =>
      f.repo.save('tree_turns', { ...first, assignmentRevision: first.assignmentRevision + 1 }, first.revision));
    assert.equal(f.jobs.validate(job.id).status, failure === 'malformed' ? 'invalid_output' : 'stale');
    const later = await f.settle('重试前的新轮次。');
    const plan = () => f.reading.planCorrections(error => { throw error; });
    plan(); plan();
    const [retry] = f.repo.list('tree_jobs', row => row.trigger?.retriesCheckpoint === job.id);
    assert.deepEqual(retry.input.turns.map(turn => turn.turnId), [first.id]);
    assert.equal(retry.input.turns[0].assignmentRevision, first.assignmentRevision + (failure === 'stale' ? 1 : 0));
    assert.equal(retry.trigger.reason, job.trigger.reason);
    if (failure === 'malformed') {
      f.receive(retry, '{');
      assert.equal(f.jobs.validate(retry.id).status, 'invalid_output');
    } else {
      assert.equal(f.validated(retry, checkpointResult()).status, 'validated');
      assert.equal(f.apply(retry).resultRef.learnedThroughTurnId, first.id);
      assert.deepEqual(f.reading.pendingTurns(f.root).map(turn => turn.id), [later.id]);
    }
    plan();
    assert.deepEqual(f.repo.list('tree_jobs', row => row.role === 'learning').map(row => row.id).sort(), [job.id, retry.id].sort());
  });
}

test('method aliases still point to the original valid claim after a previous row was rejected', async t => {
  const f = learningFixture(t);
  await f.settle();
  const job = f.reading.enqueue(f.root, 'node_leave'), sourceIds = [job.input.turns[0].sources.find(source => source.role === 'user').id];
  const claim = { content: '合成事实。', source: 'user_expressed', nodeId: f.root, sourceIds };
  const method = { extra: { kind: 'steps', text: '合成步骤' },
    short: { situation: '核对时', action: '比较原件', notApplicable: '' }, long: null, nodeId: f.root, sourceIds };
  assert.equal(f.validated(job, checkpointResult({ facts: [null, claim],
    methods: [{ ...method, serves: 'f0' }, { ...method, serves: 'f1' }] })).status, 'validated');
  const { resultRef } = f.apply(job), [itemId] = resultRef.methods.itemIds;
  assert.deepEqual(resultRef.rejected.map(row => row.item), ['facts[0]', 'methods[0]']);
  assert.equal(f.repo.get('tree_methods', digest(['method', itemId, 1])).servesItemId, resultRef.facts.itemIds[0]);
});

test('checkpoint scan responds to leave, idle, completion, and twenty turns', t => {
  const nodes = ['left', 'idle', 'done', 'count', 'less'].map(id => ({ id, status: id === 'done' ? 'completed' : 'active', statusOrigin: 'user' }));
  const queued = [];
  TreeRuntime.prototype.planScan.call({
    repo: { list: () => nodes },
    consolidation: { departedGoals: () => ['left'], dueGoals: () => ['idle'] },
    signalReflection: { active: () => false },
    learning: { planCorrections() {}, pendingTurns: id => Array(id === 'count' ? 20 : id === 'less' ? 19 : 1).fill(null), enqueue: (id, reason) => queued.push([id, reason]) },
    diagnostic: (_kind, error) => { throw error; },
  });
  assert.equal(LEARNING_CHECKPOINT_TURNS, 20);
  assert.deepEqual(queued, [['left', 'node_leave'], ['idle', 'leave_timeout'], ['done', 'node_complete'], ['count', 'turn_count']]);
});

test('compaction requests persist while a checkpoint is already prepared', async t => {
  const f = learningFixture(t), first = await f.settle(), running = f.reading.enqueue(f.root, 'node_leave');
  f.jobs.prepare(running.id);
  const second = await f.settle('尚未学习的压缩前原话。');
  assert.equal(f.reading.requestCompaction(f.root), null);
  assert.equal(f.repo.get('tree_nodes', f.root).pendingLearningThroughTurnId, second.id);
  assert.equal(f.validated(running, checkpointResult()).status, 'validated');
  assert.equal(f.apply(running).resultRef.learnedThroughTurnId, first.id);
  const next = f.reading.enqueue(f.root, f.repo.get('tree_nodes', f.root).pendingLearningReason);
  assert.equal(next.trigger.reason, 'compaction');
  assert.deepEqual(next.input.turns.map(turn => turn.turnId), [second.id]);
  assert.notEqual(f.jobs.prepare(next.id).nativeSessionId, f.jobs.get(running.id).nativeSessionId);
});

test('long input splits at a turn boundary and retains the rest after the first commit', async t => {
  const maxTokens = 1024;
  // Keep room for one turn after reserving space for the prompt and reply.
  const contextWindow = Buffer.byteLength(checkpointLearningPrompt) + maxTokens + 1024 + 7600;
  const f = learningFixture(t, { contextWindow, maxTokens });
  const first = await f.settle('合成。' + 'A'.repeat(4200)), second = await f.settle('合成。' + 'B'.repeat(4200));
  const job = f.reading.enqueue(f.root, 'turn_count');
  assert.deepEqual(job.input.turns.map(turn => turn.turnId), [first.id]);
  assert.equal(job.input.checkpoint.through, second.id);
  assert.equal(f.validated(job, checkpointResult()).status, 'validated');
  assert.equal(f.apply(job).status, 'committed');
  assert.equal(f.repo.get('tree_nodes', f.root).pendingLearningThroughTurnId, second.id);
  assert.deepEqual(f.reading.pendingTurns(f.root).map(turn => turn.id), [second.id]);
});

test('native memory tools bind current user speech and can revise a protected item', async t => {
  let run = 'seed', previousSource, itemId, step = 0;
  const f = await integratedFixture(t, ({ role, input, body }) => {
    if (role === 'attribution') return { actions: [{ action: 'continue', nodeId: input.scope.nodeIds[0] }], statusChanges: [] };
    if (role === 'learning' && input.outputProtocol === CHECKPOINT_LEARNING) return checkpointResult();
    if (role !== 'main') return minimal[role];
    const current = body.messages.flatMap(m => m.content ?? []).flatMap(block => {
      try { const value = JSON.parse(block.text ?? ''); return value.logicalTurnId ? [value] : []; } catch { return []; }
    }).at(-1).evidence[0].id;
    if (run === 'seed') { previousSource = current; return '合成答复。'; }
    const tool = { id: 'memory-' + run + '-' + (++step) };
    if (run === 'remember' && step === 1) return { tool: { ...tool, name: 'arcfold_remember', args: { kind: 'fact', content: '合成事实', sourceIds: [current] } } };
    if (run === 'edit' && step === 1) return { tool: { ...tool, name: 'arcfold_revise', args: { itemId, expectedVersion: 1, action: 'rewrite', content: '合成的新事实', sourceIds: [previousSource] } } };
    if (run === 'edit' && step === 2) return { tool: { ...tool, name: 'arcfold_revise', args: { itemId, expectedVersion: 1, action: 'rewrite', content: '合成的新事实', sourceIds: [current] } } };
    if (run === 'withdraw' && step === 1) return { tool: { ...tool, name: 'arcfold_revise', args: { itemId, expectedVersion: 1, action: 'withdraw', sourceIds: [current] } } };
    if (run === 'withdraw' && step === 2) return { tool: { ...tool, name: 'arcfold_revise', args: { itemId, expectedVersion: 2, action: 'withdraw', sourceIds: [current] } } };
    return '合成答复。';
  });
  const agent = await f.main('remember-and-revise');
  await f.turn(agent, '合成的上一轮原话。');
  run = 'remember'; step = 0;
  const remembered = await f.turn(agent, '记住这个合成事实。');
  const [item] = f.repo.list('tree_items', row => row.kind === 'fact'); itemId = item.id;
  assert.equal(item.userProtected, true);
  assert.deepEqual(f.repo.get('tree_item_versions', digest(['item_version', itemId, 1])).sourceRefs, remembered.userSourceRefs);
  run = 'edit'; step = 0;
  const revised = await f.turn(agent, '把已记事实改为合成的新事实。');
  const version = f.repo.get('tree_item_versions', digest(['item_version', itemId, 2]));
  assert.deepEqual(version.sourceRefs, revised.userSourceRefs);
  assert.equal(version.content, '合成的新事实');
  assert.equal(version.sourceKind, 'user_expressed');
  run = 'withdraw'; step = 0;
  await f.turn(agent, '明确请撤回该条目。');
  assert.equal(f.repo.get('tree_items', itemId).lifecycle, 'withdrawn');
  const results = new Map(agent.session.snapshotEvents().filter(e => e.type === 'tool/result').map(e => [e.data.message.toolCallId, e.data.message.isError]));
  assert.deepEqual([...results.values()], [false, true, false, true, false]);
});

test('a stale unsent checkpoint can freeze current evidence under its original stable key', async t => {
  const f = learningFixture(t), turn = await f.settle(), before = f.reading.enqueue(f.root, 'node_complete');
  f.jobs.prepare(before.id);
  f.repo.transaction(() => f.repo.save('tree_turns', { ...turn, assignmentRevision: turn.assignmentRevision + 1 }, turn.revision));
  assert.throws(() => f.jobs.assertCurrent(f.jobs.get(before.id)), { code: 'JOB_STALE' });
  f.jobs.transition(before.id, 'stale', { error: { code: 'JOB_STALE' } });
  const next = f.reading.enqueue(f.root, 'node_complete');
  assert.equal(next.id, before.id);
  assert.notEqual(next.inputHash, before.inputHash);
  assert.equal(next.priorCheckpoints[0].inputHash, before.inputHash);
  assert.deepEqual(next.input.turns.map(row => row.assignmentRevision), [turn.assignmentRevision + 1]);
  assert.equal(f.validated(next, checkpointResult()).status, 'validated');
  assert.equal(f.apply(next).status, 'committed');
});

test('a prepared checkpoint resumes from durable evidence exactly once after restart', async t => {
  const script = ({ role, input }) => {
    if (role === 'attribution') return { actions: [{ action: 'continue', nodeId: input.scope.nodeIds[0] }], statusChanges: [] };
    if (role === 'learning') return checkpointResult();
    return '合成答复。';
  };
  const first = await integratedFixture(t, script);
  const main = await first.main('checkpoint-before-restart'), turn = await first.turn(main, '会话重启以前的合成原话。');
  const nodeId = turn.nodeIds[0];
  const queued = first.runtime.learning.requestCompaction(nodeId);
  const prepared = first.jobs.prepare(queued.id);
  assert.ok(!first.requests.some(row => row.role === 'learning'));
  await first.shutdown();
  const second = await integratedFixture(t, script, { root: first.root });
  await second.runtime.recover();
  await second.runtime.idle();
  assert.equal(second.jobs.get(prepared.id).status, 'committed');
  assert.equal(second.jobs.get(prepared.id).nativeSessionId, prepared.nativeSessionId);
  await second.runtime.recover();
  await second.runtime.idle();
  assert.equal(second.requests.filter(row => row.role === 'learning').length, 1);
  assert.equal(second.repo.get('tree_nodes', nodeId).learnedThroughTurnId, turn.id);
});

test('new evidence restores a subsumed item without copying it or appending past checkpoint requests', async t => {
  const f = learningFixture(t);
  f.asModel('learning', [f.root]);
  const [itemId, replacement] = f.propose(f.root, { understandings: [
    { content: '这条理解还适用。', sourceRefs: [f.ref], source: 'user_expressed' },
    { content: '这条较一般的理解已经写下。', sourceRefs: [f.ref], source: 'user_expressed' },
  ] }).understandings.itemIds;
  f.asModel('consolidation', [f.root]);
  f.items.subsume(f.cmd({ itemId, version: 1, subsumedBy: replacement, sourceRefs: [f.ref] },
    { ...f.expected('tree_items', itemId), ...f.expected('tree_items', replacement) }));
  const applied = [];
  for (const speech of ['合成原话甲。', '合成原话乙。', '合成原话丙。']) {
    await f.settle(speech);
    const job = f.reading.enqueue(f.root, 'compaction'), mounted = modelView(job.input);
    assert.equal(mounted.turns.length, 1);
    assert.match(canonicalJson(mounted.turns), new RegExp(speech));
    assert.doesNotMatch(canonicalJson(mounted.turns), new RegExp(applied.length ? applied.join('|') : '无关内容'));
    const [source] = mounted.turns[0].sources;
    const existing = !applied.length ? [{ itemId, restore: true, sourceIds: [source.id] }] : [];
    assert.equal(f.validated(job, checkpointResult({ existing })).status, 'validated');
    assert.equal(f.apply(job).status, 'committed');
    assert.equal(f.repo.get('tree_items', itemId).activeVersion, 1);
    assert.equal(f.repo.get('tree_items', itemId).lifecycle, 'active');
    assert.equal(f.repo.list('tree_items').length, 2);
    applied.push(speech);
  }
});

test('a changed catalog revision invalidates frozen checkpoint evidence before a request is sent', async t => {
  const f = learningFixture(t);
  f.asModel('learning', [f.root]);
  const [id] = f.propose(f.root, { understandings: [{ content: '原合成理解。', sourceRefs: [f.ref], source: 'user_expressed' }] }).understandings.itemIds;
  await f.settle();
  const job = f.reading.enqueue(f.root, 'node_leave'), item = f.repo.get('tree_items', id);
  assert.equal(job.inputRevisionSet['tree_items:' + id], item.revision);
  f.repo.transaction(() => f.repo.save('tree_items', { ...item, validation: 'supported' }, item.revision));
  assert.throws(() => f.jobs.prepare(job.id), { code: 'JOB_STALE' });
  assert.equal(f.jobs.get(job.id).invocationIds.length, 0);
});

test('moving an earlier turn to another goal learns its corrected assignment without rewinding that goal', async t => {
  const f = learningFixture(t), earlier = await f.settle('重新归属的合成原话。');
  const another = f.create('合成目标'), latest = await f.settle('这个目标较晚的原话。', another);
  const newer = f.reading.enqueue(another, 'compaction');
  assert.equal(f.validated(newer, checkpointResult()).status, 'validated');
  assert.equal(f.apply(newer).status, 'committed');
  f.asUser();
  const correction = f.tree.correctAssignment(f.cmd({ turnId: earlier.id, nodeIds: [another], sourceRefs: [] },
    f.expected('tree_turns', earlier.id))).result.jobs[0];
  for (let i = 0; i < 2; i++) f.reading.planCorrections(error => { throw error; });
  const [job, ...duplicates] = f.repo.list('tree_jobs', job => job.input?.checkpoint?.correction === correction);
  assert.ok(job);
  assert.deepEqual(duplicates, []);
  const user = job.input.turns[0].sources.find(row => row.role === 'user');
  assert.equal(f.validated(job, checkpointResult({ facts: [{ content: '这条原话归到新目标。', source: 'user_expressed',
    nodeId: another, sourceIds: [user.id] }] })).status, 'validated');
  assert.equal(f.apply(job).resultRef.correctedTurnId, earlier.id);
  assert.equal(f.repo.get('tree_jobs', correction).status, 'committed');
  assert.equal(f.repo.get('tree_nodes', another).learnedThroughTurnId, latest.id);
  assert.deepEqual(f.reading.pendingTurns(another), []);
});

test('the original answer input decides the assessment of a restatement or a pull back', async t => {
  const f = learningFixture(t), first = await f.settle('原话须留在输入。'), answer = await f.settle('先继续。'), reaction = await f.settle('又忘了原话，回到前面。');
  const original = f.experience.material(first).sources.find(source => source.role === 'user');
  const signals = f.reading.signals;
  const invocationId = 'measurement-test-call', exposureId = 'measurement-test-exposure';
  const store = (present, targetPresent) => f.repo.transaction(() => {
    const invocation = f.repo.get('tree_invocations', invocationId);
    f.repo.save('tree_invocations', { id: invocationId, jobId: 'test-main-job', role: 'main', nativeSessionId: answer.sessionId,
      nativeTurn: answer.nativeTurn, ordinal: 1, modelConfigHash: 'test', promptHash: 'test', inputHash: 'test',
      allowedTools: [], state: 'result_received', inputOriginals: {
        fingerprints: present ? [digest([original.ref.messageId, original.content])] : [],
        embeddedSourceIds: [], incompleteHistory: false,
      } }, invocation?.revision);
    const previous = f.repo.get('tree_exposures', exposureId);
    f.repo.save('tree_exposures', { id: exposureId, invocationId, role: 'main', nodeIds: targetPresent ? [f.root] : [],
      backgroundNodeIds: [], itemVersions: [], summaryVersions: [], renderedHash: 'test', treeRevision: 1,
      modelSessionId: answer.sessionId, boundaryIndex: 0 }, previous?.revision);
  });
  const subject = { kind: 'source', ref: original.ref, quote: original.text }, goal = { kind: 'goal', id: f.root };
  assert.throws(() => signals.assessment('restatement', subject, reaction), { code: 'SIGNAL_EXPOSURE_REQUIRED' });
  store(true, true);
  assert.equal(signals.assessment('restatement', subject, reaction), '偏好与指令遵循');
  assert.equal(signals.assessment('off_topic', goal, reaction), '目标保持');
  store(false, false);
  assert.equal(signals.assessment('restatement', subject, reaction), '共同基础');
  assert.equal(signals.assessment('off_topic', goal, reaction), '共同基础');
});

test('learning keeps the expected effect tied to the named method subject', async t => {
  const f = learningFixture(t), turn = await f.settle(), job = f.reading.enqueue(f.root, 'node_complete');
  const sourceId = job.input.turns[0].sources.find(source => source.role === 'user').id;
  const location = { nodeId: f.root, sourceIds: [sourceId] };
  const expectedEffect = { category: 'off_topic', change: 'less', text: '少偏离已经指定的目标', subject: { kind: 'goal', id: f.root } };
  const output = checkpointResult({
    understandings: [{ ...location, content: '用户明确指定了合成目标', source: 'user_expressed' }],
    methods: [{ ...location, serves: 'u0', extra: { kind: 'steps', text: '先核对当前目标' },
      short: { situation: '切换话题时', action: '核对目标', notApplicable: '' }, long: null, expectedEffect }],
  });
  assert.equal(f.validated(job, output).status, 'validated');
  const done = f.apply(job), [id] = done.resultRef.methods.itemIds;
  assert.deepEqual(f.repo.get('tree_methods', digest(['method', id, 1])).expectation, expectedEffect);
});
