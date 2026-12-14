import { TreeModelOwner } from '../src/tree/model-owner.mjs';
import { directoryContext } from '../src/learning-runner.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import * as Directory from '@deepseek-ai/dsh-tool-working-directory';
import { bootstrapFixture } from './fixtures/tree-integration/bootstrap.mjs';
import { emptyLearning } from './fixtures/tree-learning/helpers.mjs';
import { active } from './fixtures/tree-model/native.mjs';

test('native main continues in each directory selected by the tool in the same turn', async t => {
  let steps = 0;
  const f = await bootstrapFixture(t, row => {
    if (row.role === 'attribution') return { actions: [{ action: 'continue', nodeId: row.input.scope.nodeIds[0] }], statusChanges: [] };
    if (row.role !== 'main') return emptyLearning();
    const cd = ['one', 'two'][steps++];
    return cd ? { tool: { id: 'cd-' + cd, name: 'working_directory', args: { cd } } } : '完成';
  }, { nativeModels: true, nativeHost: true });
  const target = join(f.workspace, 'one', 'two');
  mkdirSync(target, { recursive: true });
  const agent = await f.main('directory-test', async ctx => { await active(await ctx.plugin(Directory)); });
  await f.turn(agent, '依次进入两个子目录');
  const reason = agent.session.snapshotEvents().findLast(e => e.type === 'turn/end').data.reason;
  assert.equal(reason.kind, 'completed', JSON.stringify(reason));
  assert.equal(steps, 3);
  assert.equal(f.ctx.workingDirectory.get(agent.session), target);
});

test('reject incomplete directory changes and stale context even for an admitted request', () => {
  const original = [
    { seq: 1, type: 'turn/start', data: { turn: 2 } },
    { seq: 2, type: 'tool/call', data: { turn: 2, step: 1, name: 'working_directory', callId: 'c', arguments: '{"cd":"sub"}' } },
    { seq: 3, type: 'working-directory/change', data: { cwd: '/sub' } },
    { seq: 4, type: 'tool/result', data: { turn: 2, step: 1, message: { toolCallId: 'c', isError: false, content: [{ type: 'text', text: '/sub' }] } } },
  ];
  function check(edit) {
    const f = { events: structuredClone(original), messages: [directoryContext('/sub')], role: 'main', cwd: '/sub' };
    edit(f);
    const session = { id: 'a', snapshotEvents: () => f.events };
    const owner = {
      identity: () => ({ metadata: { turn: 2, step: 2, stepStartSeq: 6 } }),
      jobFor: () => ({ status: 'submitted', role: f.role, trigger: { nativeTurn: 2, nativeSessionId: 'a' }, modelConfig: { cwd: '/' } }),
      host: { sessions: { get: () => session }, workingDirectory: { get: () => f.cwd } },
    };
    TreeModelOwner.prototype.assertRequest.call(owner, { sessionId: 'a', messages: f.messages });
  }
  check(() => {});
  for (const edit of [
    f => { f.role = 'learning'; },
    f => { f.events[1].data.turn = 1; },
    f => { f.events[1].data.arguments = '{}'; },
    f => { f.events[3].data.message.isError = true; },
    f => { f.events[3].data.message.toolCallId = 'other'; },
    f => { f.events[3].data.message.content[0].text = '/other'; },
    f => { f.events.splice(2, 1); },
    f => { f.events.pop(); },
    f => { f.messages.push(directoryContext('/')); },
    f => { f.messages[0].content = directoryContext('/').content; },
    f => { f.cwd = '/other'; },
    f => { f.events.push({ ...f.events[2], seq: 7 }); },
  ]) assert.throws(() => check(edit), /Native working directory changed/);
});
