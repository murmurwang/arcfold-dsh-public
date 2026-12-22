import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/tree-domain/helpers.mjs';
import { digest } from '../src/tree/contracts.mjs';
import { commitGroup, freezeScope, learningView } from '../src/tree/cognition.mjs';
import { runResearch, runWithReads } from '../src/tree/cognition-inquiry.mjs';

function scenario(t, purpose = 'time') {
  const { repo, create, source } = fixture(t);
  const rootId = create('设计编辑器'), plan = create('制定计划', rootId), jobs = create('长任务', rootId);
  const preview = create('预览', rootId), other = create('演示');
  const nodeIds = [rootId, plan, jobs, preview];
  const originals = new Map();
  function event(id, text) {
    const ref = source(text);
    originals.set(digest(ref), { id, text, role:'user', origin:'user', sha256:ref.sha256 });
    return { id, version:1, ref };
  }
  const sources = [event('E01','计划须能编辑'), event('E02','长任务必须能接管'),
    event('E03','一、手动刷新。二、立即回滚。'),event('E04','第二个，只限临时预览。')];
  const external = event('O1','外根原件不得展开');
  const resolveSource = ref => originals.get(digest(ref));
  const initial = freezeScope(repo, { purpose:'extract', batchId:'setup', sources:[...sources,external],
    nodeIds:[...nodeIds,other], writableNodeIds:[...nodeIds,other], resolveSource });
  function item(nodeId, ref, content, sourceRefs, questions) {
    return { ref, nodeId, subject:content, content, kind:'understanding', reason:'合成经历',
      sourceKind:'user_expressed', sourceRefs, questions:questions.map((question,i) => ({ ref:'q'+i,question,choice:'决定是否自动化' })) };
  }
  const seeded = commitGroup(repo, initial, {groupId:'setup', previous:[], current:[
    item(plan,'I1','计划可编辑',['E01'],[]), item(jobs,'I2','长任务可接管',['E02'],['需要审批吗？']),
    item(rootId,'I3','保留干预能力',['E01','E02'],['可回滚吗？','何时接管？']),
    item(other,'I4','演示时能介入',['O1'],['能撤销吗？'])
  ]});
  assert.ok(seeded.ok, seeded.reason);
  const scope = { purpose, batchId:'trial', rootId, cutoff:4, resolveSource, sources, nodeIds, writableNodeIds:[...nodeIds] };
  if (purpose === 'match') scope.nodeIds = [...nodeIds,other];
  const items = learningView(repo, scope);
  scope.candidates = items.map(({id,version}) => ({id,version}));
  const goals = nodeIds.map(id => repo.get('tree_nodes',id));
  const matches = items.filter(i => i.questions.length).map(({id,version}) => ({id,version,facts:[{id:'E04',version:1,reason:'比较可逆性'}]}));
  return { repo, scope, items, goals, matches, mode:purpose, prompt:'提取与匹配', input:{event:'E04'} };
}
function keep({id,version,nodeId,questions}) {
  return { id,version,nodeId,action:'keep',reason:'条件不同',sourceRefs:['E04'],parts:'判断仍成立',refs:[],
    questionActions:questions.map(q => ({id:q.id,action:'keep',reason:'仍待区分'})) };
}
const answer = input => ({ groups:input.items.map(row => ({previous:[keep(row)],current:[]})) });

test('S07 同根合研保留逐项关联、完整问题和原件，交给实际提交接口', async t => {
  const o = scenario(t);
  o.matches[0].facts.push(o.matches[0].facts[0]);
  const result = await runResearch({ ...o, invoke({input,prompt}) {
    assert.match(prompt,/旧解释/);
    assert.match(prompt,/不同预测/);
    assert.equal(input.items.length, 2);
    assert.equal(input.sources.length, 3);
    for (const i of input.items) assert.deepEqual(i.facts.map(f => f.id), ['E04']);
    return answer(input);
  }});
  assert.ok(result.complete, result.reason);
  assert.equal(result.calls.length, 1);
  for (const [i,g] of result.result.groups.entries()) {
    const receipt = commitGroup(o.repo, freezeScope(o.repo,o.scope), {...g,groupId:'keep'+i});
    assert.ok(receipt.ok, receipt.reason);
    assert.equal(receipt.items[0].version,1);
  }
});

test('S06 可回查的背景、原件丢失和合法空结果区分', async t => {
  const o = scenario(t,'match');
  const read = { kind:'source',id:'E03',version:1 };
  const invoke = ({input}) => {
    if (!input.readResults) return {reads:[read]};
    assert.match(input.readResults[0].value.text,/立即回滚/);
    return {groups:[],matches:[]};
  };
  const ok = await runWithReads({...o,invoke});
  assert.deepEqual(ok.result.matches,[]);
  assert.equal(ok.calls.length,2);
  const failed = await runWithReads({...o,invoke,read:() => ({ok:false,reason:'missing'})});
  assert.equal(failed.complete,false);
  assert.equal(failed.reason,'missing');
  assert.equal(failed.result,null);
  assert.deepEqual(failed.unread,[read]);
});

test('S08 目录展开外根仅给认识，禁止外根原件、整根探索和越过当前目录', async t => {
  const o = scenario(t,'match');
  const item = o.items.find(i => i.content === '演示时能介入');
  const candidate = { kind:'candidate',id:item.id,version:item.version };
  const result = await runWithReads({...o, invoke({input}) {
    if (!input.readResults) return {reads:[candidate]};
    assert.equal(input.readResults[0].value.content,item.content);
    assert.doesNotMatch(JSON.stringify(input),/O1|外根原件|sourceRefs/);
    return {matches:[]};
  }});
  assert.ok(result.complete,result.reason);
  assert.deepEqual(result.expanded,[{id:item.id,version:1}]);
  assert.equal(result.unopened.length,o.items.length-1);
  for (const request of [{kind:'source',id:'O1',version:1},{kind:'history',id:item.nodeId,version:1},
    {...candidate,version:2}]) {
    const denied = await runWithReads({...o,invoke:() => ({reads:[request]})});
    assert.equal(denied.complete,false);
    assert.equal(denied.calls.length,1);
  }
});

test('S08 撤权或禁止共同处理时不再发出含正文的请求', async t => {
  const o = scenario(t,'match');
  const { id,version } = o.items.find(i => i.content === '演示时能介入');
  let revoked = false;
  o.scope.allow = request => !(request.id === id && revoked);
  const denied = await runWithReads({...o,invoke() {
    revoked = true;
    return {reads:[{kind:'candidate',id,version}]};
  }});
  assert.equal(denied.reason,'FORBIDDEN');
  assert.equal(denied.calls.length,1);
  o.scope.allow = r => !(r.op === 'combine' && r.id === id);
  const blocked = await runWithReads(o);
  assert.equal(blocked.reason,'FORBIDDEN');
  assert.equal(blocked.calls.length,0);
});

test('S07/S09 标记遗漏处置与问题，允许共用原件', async t => {
  const o = scenario(t);
  for (const reason of ['missing-disposition','question-disposition','foreign-evidence']) {
    const result = await runResearch({...o,invoke({input}) {
      const response = answer(input);
      if (reason === 'missing-disposition') response.groups.pop();
      if (reason === 'question-disposition') response.groups[0].previous[0].questionActions.pop();
      if (reason === 'foreign-evidence') response.groups.find(g => g.previous[0].questionActions.length === 1).previous[0].sourceRefs = ['E01'];
      return response;
    }});
    assert.ok(result.complete);
    assert.equal(result.result.missing.length,reason==='missing-disposition'?1:0);
    assert.deepEqual(result.result.problems.filter(Boolean),reason==='question-disposition'?[reason]:[]);
  }
});

test('S10 全根含无问题认识和完整树，按目标查历史，按引用核原件', async t => {
  const o = scenario(t,'space');
  const result = await runResearch({...o, read:r => r.kind === 'history' ? {ok:true,value:[{id:'E01',version:1}]} : {ok:true},
    invoke({input,prompt}) {
      assert.match(prompt,/整棵树/);
      assert.equal(input.items.length,3);
      assert.equal(input.goals.length,4);
      assert.ok(input.items.some(i => !i.questions.length));
      assert.equal(input.sources,undefined);
      assert.doesNotMatch(JSON.stringify(input),/演示时|外根原件/);
      const goal = input.goals.find(g => g.name === '制定计划');
      if (!input.readResults) return {reads:[{kind:'history',id:goal.id,version:goal.revision}]};
      if (input.readResults.length === 1) return {reads:[{kind:'source',...input.readResults[0].value[0]}]};
      assert.equal(input.readResults[1].value.text,'计划须能编辑');
      return {groups:[]};
    }});
  assert.ok(result.complete,result.reason);
  assert.equal(result.calls.length,3);
});

test('S14 空间分批后综合才给结果；失败恢复跳过已读，综合超限保留完整恢复点', async t => {
  const o = scenario(t,'space');
  const phases = [];
  let saved;
  const opts = {...o, fits:({input}) => input.stage === 'synthesis' || input.items.length === 1,
    saveCheckpoint: state => { saved = state; }, invoke({input}) {
      phases.push(input.stage);
      assert.equal(input.goals.length,4);
      for (const i of input.items) assert.deepEqual(i.questions,o.items.find(r => r.id === i.id).questions);
      if (input.stage === 'part') {
        if (phases.length === 2) throw new Error('停机');
        return {findings:[{judgment:'对照选择',itemIds:[input.items[0].id],sourceRefs:[]}]};
      }
      assert.equal(input.items.length,3);
      assert.equal(input.findings.length,3);
      return {groups:[]};
    }};
  const first = await runResearch(opts);
  assert.equal(first.status,'failed');
  assert.equal(first.result,null);
  assert.equal(saved.parts.length,1);
  const second = await runResearch({...opts, checkpoint:saved, fits:({input}) => input.items.length === 1});
  assert.equal(second.reason,'synthesis-capacity');
  assert.equal(second.result,null);
  assert.equal(second.calls.length,2);
  const resumed = await runResearch({...opts,checkpoint:saved});
  assert.ok(resumed.complete,resumed.reason);
  assert.equal(resumed.calls.length,1);
  assert.deepEqual(phases,['part','part','part','part','synthesis']);
  const tooSmall = await runResearch({...opts,maxBytes:1,fits:undefined});
  assert.equal(tooSmall.reason,'item-capacity');
  assert.equal(tooSmall.unread.length,3);
  assert.equal(tooSmall.calls.length,0);
});

test('S14 时间材料分完整事件，综合保留各自关联；不可分事件标明未完成', async t => {
  const o = scenario(t);
  const originals = [];
  const result = await runResearch({...o,fits:({input}) => !input.sources || input.sources.length === 1,
    invoke({input}) {
      if (input.stage === 'part') {
        originals.push(input.sources[0].text);
        return {findings:[{judgment:'核查原件',itemIds:[input.items[0].id],sourceRefs:[input.sources[0].id]}]};
      }
      assert.equal(input.stage,'synthesis');
      return answer(input);
    }});
  assert.ok(result.complete,result.reason);
  assert.equal(originals.length,5);
  assert.deepEqual(new Set(originals),new Set(['计划须能编辑','长任务必须能接管','第二个，只限临时预览。']));
  const blocked = await runResearch({...o,maxBytes:1});
  assert.equal(blocked.reason,'event-capacity');
});

test('S06–S10 由实际经历调度触发，背景不计为新事实，按本根研究', async t => {
  const { EpisodeScheduler } = await import('../src/tree/episode-scheduler.mjs');
  const o = scenario(t);
  const { repo,scope } = o;
  const preview = o.goals.find(g => g.name === '预览').id;
  const trace = [];
  let now = 0;
  function respond({input}) {
    if (input.mode === 'time') return answer(input);
    if (input.mode === 'space') return input.readResults ? {groups:[]} : {reads:[{kind:'source',id:'E01',version:1}]};
    const sibling = input.directory.find(i => i.judgment === '长任务可接管');
    if (!input.readResults) return {reads:[{kind:'candidate',id:sibling.id,version:sibling.version}]};
    return {groups:[],matches:[sibling,...input.items].map(({id,version}) => ({
      id,version,fact:'选择本地预览',reason:'比较立即回滚与人工接管',sourceIds:['E03','E04']
    }))};
  }
  const scheduler = new EpisodeScheduler({ repo,resolveSource:scope.resolveSource,now:() => now,
    invoke(packet) {
      const output = respond(packet);
      trace.push({prompt:packet.prompt,input:packet.input,output});
      return output;
    }});
  scheduler.initialize();
  for (const [i,source] of scope.sources.slice(2).entries()) {
    scheduler.record({ id:'preview-'+i,sessionId:'session',nodeIds:[preview],
      ancestorPaths:[repo.ancestors(preview).map(n => n.id)],status:'settled',
      startedAt:'2026-01-01T00:00:0'+i+'Z',experienceRefs:[source.ref] }, i === 0);
  }
  scheduler.boundary('switch',[preview]);
  await scheduler.drain();
  await scheduler.drain();
  const time = trace.find(x => x.input.mode === 'time');
  assert.ok(time,JSON.stringify(scheduler.tasks));
  assert.equal(time.input.items.length,2);
  for (const row of time.input.items) {
    assert.deepEqual(row.facts.map(f => f.id),['E04']);
    assert.deepEqual(row.facts[0].context,['E03']);
  }
  assert.equal(time.input.sources.find(s => s.id === 'E04').turnId,'preview-1');
  assert.equal(time.input.sources.find(s => s.id === 'E03').turnId,'preview-0');
  now = 599999;
  await scheduler.drain();
  assert.equal(trace.length,3);
  now++;
  await scheduler.drain();
  assert.equal(trace.length,5);
  assert.equal(trace.at(-1).input.readResults[0].value.id,'E01');
  assert.ok(scheduler.tasks.every(task => task.status === 'done'),JSON.stringify(scheduler.tasks));
});

test('S08 可分别研究但不允许与另一项依据同看时分开，无权材料不随目录转交', async t => {
  const o = scenario(t);
  const jobs = o.items.find(i => i.content === '长任务可接管');
  o.scope.allow = ({op,id,withRefs}) => !(op === 'combine' && id === jobs.id && withRefs.some(s => s.id === 'E01'));
  const seen = [];
  const result = await runResearch({...o,invoke({input}) {
    seen.push(input);
    return answer(input);
  }});
  assert.ok(result.complete,result.reason);
  assert.equal(seen.length,2);
  for (const input of seen) {
    assert.equal(input.items.length,1);
    assert.deepEqual(input.directory,[]);
    if (input.items[0].id === jobs.id) assert.doesNotMatch(JSON.stringify(input),/E01/);
  }
});

test('S08 提取单独运行或目录未提供时不能展开，恢复前撤回来源也不能综合', async t => {
  const o = scenario(t,'match');
  const candidate = o.scope.candidates.at(-1);
  for (const extra of [{input:{duties:['extract']}},{candidates:[]}]) {
    const result = await runWithReads({...o,...extra,invoke:() => ({reads:[{kind:'candidate',...candidate}]})});
    assert.equal(result.calls.length,1);
    assert.equal(result.complete,false);
  }
  const r = scenario(t,'space');
  const failed = await runResearch({...r, fits:({input}) => input.stage === 'part' && input.items.length === 1,
    invoke:({input}) => ({findings:[{judgment:'复核',sourceRefs:[],itemIds:[input.items[0].id]}]})});
  assert.equal(failed.reason,'synthesis-capacity');
  r.scope.resolveSource = () => null;
  const blocked = await runResearch({...r,checkpoint:failed.checkpoint});
  assert.equal(blocked.complete,false);
  assert.equal(blocked.calls.length,0);
});
