import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson } from '../src/tree/contracts.mjs';
import { InductionService } from '../src/tree/induction.mjs';
import { TreeModelOwner } from '../src/tree/model-owner.mjs';
import { modelView } from '../src/tree/model-view.mjs';
import { NativeModelRecords } from '../src/tree/native-model-records.mjs';
import { checkpointResult, learningFixture } from './fixtures/tree-learning/helpers.mjs';

async function fixture(t, provider = 'chatgpt-plan-test') {
  const f = learningFixture(t), node = f.seedGoal('合成目标');
  const induction = new InductionService({ repository: f.repo, jobs: f.jobs, learning: f.checkpoints,
    contextBuilder: f.builder, modelConfig: role => ({ ...f.config(role), budgetScope: 'dsh-native', provider }) });
  async function learn(text) {
    const turn = await f.turn(node, text);
    assert.equal(f.complete(f.learning.enqueue(turn.id, node), checkpointResult()).status, 'committed');
    return induction.plan(f.repo.get('tree_nodes', node), 'node_leave');
  }
  const plan = await learn('第一轮'), job = induction.enqueue(plan), { id, inputHash } = job;
  f.jobs.prepare(id);
  const message = { role: 'user', id: 'input', source: { kind: 'arcfold/tree-job', jobId: id, inputHash },
    content: [{ type: 'text', text: canonicalJson(modelView(job.input)) }] };
  f.jobs.bindMessage(id, message);
  f.jobs.submit(id);
  const { ledgerRequestId: requestId } = f.jobs.admitInvocation(id, {
    turn: 1, step: 1, stepStartSeq: 2, requestHash: 'synthetic', allowedTools: [] });
  const records = new NativeModelRecords(f.repo);
  records.write(requestId, { kind: 'dsh-native-response-v1', requestId, status: 'failed', finish: 'error' });
  const events = [{ seq: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 3, type: 'user/message', data: message },
    { seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'error',
      error: { code: 'CHATGPT_STREAM_INTERRUPTED', message: 'interrupted' } } } }];
  const owner = new TreeModelOwner({ jobs: f.jobs, ledgerLookup: key => records.get(key) });
  owner.readEvents = async () => events;
  return { ...f, owner, induction, events, records, requestId, id, plan, learn, node };
}

for (const code of ['CHATGPT_RESPONSE_TIMEOUT', 'CHATGPT_STREAM_INTERRUPTED'])
for (const recover of [false, true]) test(code + ' releases induction without replay on ' +
  (recover ? 'restart' : 'turn end'), async t => {
  const { owner, jobs, induction, id, plan, learn, node, events, repo } = await fixture(t);
  events.at(-1).data.reason.error.code = code;
  if (recover) {
    jobs.transition(id, 'unknown', { error: { code: 'RESULT_UNKNOWN', message: 'unknown' } });
    assert.equal(induction.active(node), true);
    await owner.recover();
  } else owner.consume(id, events);
  const job = jobs.get(id);
  assert.equal(job.status, 'failed');
  assert.equal(job.error.code, 'INDUCTION_INTERRUPTED');
  assert.equal(job.error.nativeCode, code);
  assert.ok(job.eventsHash && job.nativeLogRef);
  assert.equal(induction.active(node), false);
  assert.equal(induction.enqueue(plan).id, id);
  await owner.recover();
  assert.equal((await owner.run(id)).status, 'failed');
  assert.equal(repo.list('tree_invocations').length, 1);
  const next = induction.enqueue(await learn('新一轮'));
  assert.notEqual(next.id, id);
  assert.equal(jobs.prepare(next.id).status, 'prepared');
});

test('uncertain or conflicting evidence keeps induction blocked', async t => {
  const { owner, events, id, records, requestId, jobs, induction, node } = await fixture(t);
  const unknown = rows => assert.throws(() => owner.consume(id, rows), { code: 'RESULT_UNKNOWN' });
  const [start, input, end] = events;
  unknown([start, input]);
  unknown([start, input, input, end]);
  unknown([start, input, { type: 'assistant/message', seq: 4 }, end]);
  unknown([start, { ...input, data: { ...input.data, id: 'other' } }, end]);
  const other = structuredClone(events);
  other.at(-1).data.reason.error.code = 'OTHER';
  unknown(other);
  records.write(requestId, { status: 'started' });
  unknown(events);
  records.write(requestId, { status: 'failed', requestId: 'other' });
  await owner.recover();
  assert.equal(jobs.get(id).status, 'unknown');
  assert.equal(induction.active(node), true);
});

test('another provider cannot release the goal with the same code', async t => {
  const { owner, id, events } = await fixture(t, 'other');
  assert.throws(() => owner.consume(id, events), { code: 'RESULT_UNKNOWN' });
});
