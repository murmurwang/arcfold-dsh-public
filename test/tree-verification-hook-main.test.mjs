import test from 'node:test';
import assert from 'node:assert/strict';
import { integratedFixture } from './fixtures/tree-integration/native.mjs';
import { checkpointResult } from './fixtures/tree-learning/helpers.mjs';
import { inductionResult, minimal } from './fixtures/tree-model/contracts.mjs';
import { INDUCTION_PROTOCOL } from '../src/tree/induction-prompt.mjs';
import { REFLECTION_PROTOCOL } from '../src/tree/reflection-prompt.mjs';
import { method } from './fixtures/tree-domain/helpers.mjs';
import { ItemService } from '../src/tree/items.mjs';

test('a verified harden reminder reaches the next main request only in its method scope', async t => {
  const reminder = '交付草稿前逐项核对合成清单。';
  let createGoal = '整理草稿', methodId, longItemId, readNext = false, verify = true;
  const f = await integratedFixture(t, ({ role, input }) => {
    if (role === 'attribution') return { actions: [createGoal ? { action: 'create', selected: true, name: createGoal } : { action: 'continue', nodeId: input.scope.nodeIds[0] }], statusChanges: [] };
    if (role === 'learning') return checkpointResult({ signals: verify ? input.turns.filter(turn =>
      turn.sources.some(source => source.role === 'user' && source.text.includes('请核对清单'))).map(turn =>
      ({ type: 'intent_missed', turnId: turn.turnId, sourceId: turn.sources.find(source => source.role === 'user').id, subject: { kind: 'item', id: methodId } })) : [] });
    if (role === 'verification' && input.outputProtocol === REFLECTION_PROTOCOL) {
      const [signal] = input.signals;
      return { attributions: input.signals.map(entry => ({ signalId: entry.id, itemId: methodId, followed: false, reason: '答复漏了核对清单' })),
        fixes: [{ op: 'harden', itemId: methodId, itemVersion: 1, signalIds: [signal.id], reason: '合成答复漏做核对',
          sourceIds: [signal.sourceId], detail: { hooks: [{ moment: 'user_message', action: 'add_context', conditions: [], message: reminder }] } }], notes: [] };
    }
    if (input?.outputProtocol === INDUCTION_PROTOCOL) return inductionResult(input);
    if (role !== 'main') return minimal[role];
    if (readNext) {
      readNext = false;
      return { tool: { id: 'reflection-read-long', name: 'arcfold_read_item', args: { itemId: longItemId } } };
    }
    return '合成答复。';
  });
  const agent = await f.main('harden-main'), first = await f.turn(agent, '整理草稿。');
  const nodeId = first.nodeIds[0];
  const items = new ItemService({ repository: f.repo, resolveSource: f.runtime.resolveSource,
    context: () => ({ actor: { kind: 'model', role: 'learning', id: 'fixture-learning' }, nodeIds: [nodeId] }) });
  const proposal = { ...method(first.userSourceRefs), hooks: [] };
  const [id] = items.commitLegacyProposal({ requestId: 'fixture-method', expected: {},
    input: { nodeId, understandings: [], methods: [proposal], supplements: [] } }).result.methods.itemIds;
  methodId = id;
  [longItemId] = items.commitProposal({ requestId: 'fixture-long-fact', expected: {},
    input: { nodeId, facts: [{ content: '用于检查截断的合成原话。'.repeat(70), source: 'user_expressed', sourceRefs: first.userSourceRefs }] } }).result.facts.itemIds;
  createGoal = null;
  readNext = true;
  const withRead = await f.turn(agent, '修改草稿，请核对清单。');
  const withoutRead = await f.turn(agent, '草稿又修改了，请核对清单。');
  f.runtime.learning.requestCompaction(nodeId);
  await f.runtime.idle();
  const [applied] = f.repo.list('tree_jobs', job => job.input.outputProtocol === REFLECTION_PROTOCOL);
  assert.equal(applied.status, 'committed', JSON.stringify(applied.error));
  const { input } = f.requests.find(row => row.input?.outputProtocol === REFLECTION_PROTOCOL);
  assert.ok(input.turns.every(turn => turn.fullItemIds.includes(methodId) && turn.truncatedItemIds.includes(longItemId)));
  const readIds = new Map(input.turns.map(turn => [turn.turnId, turn.readItemIds]));
  assert.ok(readIds.get(withRead.id).includes(longItemId));
  assert.equal(readIds.get(withoutRead.id).includes(longItemId), false);
  assert.deepEqual(applied.resultRef.rejected, []);
  assert.deepEqual(applied.resultRef.attributions.map(row => row.stage), ['用上', '用上']);
  assert.ok(applied.resultRef.attributions.every(row => row.exposureIds.length));
  assert.equal(f.repo.list('tree_repairs', row => row.itemId === methodId)[0].stage, '用上');
  verify = false;

  const mainRequests = () => f.requests.filter(row => row.role === 'main');
  const hasReminder = request => request.body.messages.some(m => m.content?.some(block => block.type === 'text' && block.text.includes(reminder)));
  const runsFor = turn => f.repo.list('tree_hook_runs', run => run.logicalTurnId === turn.logicalTurnId && run.result.message === reminder);
  const previous = mainRequests().length;
  const next = await f.turn(agent, '继续修改草稿。');
  assert.deepEqual(runsFor(next).map(r => [r.result.status, r.result.action]), [['matched', 'add_context']]);
  assert.equal(mainRequests().length, previous + 1);
  assert.ok(hasReminder(mainRequests().at(-1)), 'the synthetic provider received the reminder in the real main request');

  createGoal = '整理照片';
  const other = await f.turn(await f.main('harden-other'), '为照片建立目录。');
  assert.notDeepEqual(other.nodeIds, next.nodeIds);
  assert.deepEqual(runsFor(other), []);
  assert.equal(hasReminder(mainRequests().at(-1)), false);
});
