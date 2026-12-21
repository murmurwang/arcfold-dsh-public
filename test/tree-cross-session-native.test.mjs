import test from 'node:test';
import assert from 'node:assert/strict';
import { integratedFixture } from './fixtures/tree-integration/native.mjs';
import { checkpointResult, emptyVerification } from './fixtures/tree-learning/helpers.mjs';

import { inductionResult } from './fixtures/tree-model/contracts.mjs';

test('native provider receives the other session’s same-goal answer without sibling history', async t => {
  const f = await integratedFixture(t, (row, runtime) => {
    if (row.role === 'attribution') {
      const user = row.input.sources.find(source => source.role === 'user').text;
      const name = user.includes('相册') ? '相册' : '活动';
      const node = runtime.repo.list('tree_nodes', item => item.name === name)[0];
      return { actions: [node ? { action: 'switch', nodeId: node.id } : { action: 'create_child', selected: true, parentId: runtime.repo.rootId(), name }], statusChanges: [] };
    }
    if (row.role === 'learning') return checkpointResult();
    if (row.role === 'verification') return emptyVerification();
    if (row.role === 'consolidation') return inductionResult(row.input);
    return JSON.stringify(row.body.messages).includes('相册私有') ? '相册独有答复' : '集合、慢行观察、结束收尾';
  });
  // This fixture checks context selection. The attribution deadline has its
  // own tests and can expire before a synthetic answer in the loaded full suite.
  f.runtime.attribution.timers = { setTimeout: callback => setTimeout(callback, 60_000), clearTimeout };
  const first = await f.main('prior-session'), second = await f.main('current-session');
  await f.turn(first, '活动：请列三步');
  await f.turn(first, '相册：相册私有');
  await f.turn(second, '活动：保持三步');
  const layers = second.session.deriveMessages().filter(m => m.source?.layer);
  assert.ok(layers.length >= 2 && layers.every(m => m.source.layer.mode === 'full'));
  const request = JSON.stringify(f.requests.filter(row => row.role === 'main').at(-1).body);
  assert.ok(request.includes('集合、慢行观察、结束收尾'));
  assert.ok(!request.includes('相册私有'));
  assert.ok(!request.includes('相册独有答复'));
});

test('a new session leaving a goal schedules exactly one induction per completed departure', async t => {
  const f = await integratedFixture(t, (row, runtime) => {
    if (row.role === 'attribution') {
      const name = row.input.sources.find(s => s.origin === 'user').text.split('：')[0];
      const node = runtime.repo.list('tree_nodes', item => item.name === name)[0];
      return { actions: [node ? { action: 'switch', nodeId: node.id } : { action: 'create', selected: true, name }], statusChanges: [] };
    }
    if (row.role === 'learning') return checkpointResult();
    if (row.role === 'verification') return emptyVerification();
    if (row.role === 'consolidation') return inductionResult(row.input);
    return '合成答复';
  }, { historicalScheduler: true });
  f.runtime.attribution.timers = { setTimeout: callback => setTimeout(callback, 60_000), clearTimeout };
  const a = await f.main('session-a'), b = await f.main('session-b');
  const turn = async (agent, text) => {
    const result = await f.turn(agent, text);
    assert.equal(result.status, 'settled');
    return result;
  };
  const leaves = () => f.repo.list('tree_jobs', job => job.role === 'consolidation');
  const check = expected => {
    assert.deepEqual(leaves().map(job => [job.nodeIds[0], job.trigger.reason, job.status]).sort(),
      expected.map(id => [id, 'node_leave', 'committed']).sort());
    assert.equal(f.requests.filter(request => request.role === 'consolidation').length, expected.length);
  };
  const first = await turn(a, '甲：第一轮'), second = await turn(a, '甲：第二轮'), third = await turn(a, '甲：第三轮');
  const [x] = first.nodeIds;
  assert.deepEqual([second.nodeIds, third.nodeIds], [[x], [x]]);
  check([]);
  const [y] = (await turn(b, '乙：第一轮')).nodeIds;
  assert.notEqual(x, y);
  check([x]);
  const learning = f.repo.list('tree_jobs', job => job.role === 'learning' && job.nodeIds[0] === x)[0];
  assert.deepEqual(learning.input.turns.map(row => row.turnId), [first.id, second.id, third.id]);
  assert.equal(leaves()[0].input.induction.turnId, third.id);
  assert.equal(f.runtime.builder.glance(f.repo.get('tree_nodes', x)).oneLine, '合成概况');
  await turn(b, '乙：第二轮，仍是乙');
  check([x]);
  await turn(a, '甲：第四轮，回到甲');
  check([x, y]);
  await turn(b, '乙：第三轮，回到乙');
  check([x, y, x]);
});
