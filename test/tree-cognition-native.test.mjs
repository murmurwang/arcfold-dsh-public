import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { integratedFixture } from './fixtures/tree-integration/native.mjs';
import { commitGroup, freezeScope, learningView } from '../src/tree/cognition.mjs';

const question = (ref,question) => ({ref,question,choice:'是否自动开始'});
const item = (ref,nodeId,content,sourceRefs,questions=[]) => ({ref,kind:'understanding',nodeId,content,
  subject:'保留干预能力',reason:'范围由原件限定',sourceKind:'assistant_inferred',sourceRefs,questions});
const old = '自动化设计应保留干预能力，审批条件待定';
const revised = '能立即回滚的临时操作可用撤销保留干预能力';
const local = '只有本地临时预览可自动重建，因为可以立即回滚';
function payload(body) {
  for (const message of body.messages.toReversed()) for (const part of message.content ?? []) {
    if (part.type !== 'text') continue;
    try {
      const obj=JSON.parse(part.text);
      if (obj.duties || obj.mode) return obj;
    } catch {}
  }
}

test('native user → attribution → A → combined evidence → time → idle space → natural request',async t=>{
  let clock=0, product,preview,jobs,plan,step=0,original,matched,source;
  const trace=[];
  function respond(row) {
    if (row.role==='attribution') {
      const actions = step===0 ? [{action:'create',name:'设计编辑器',selected:true}] :
        step===1 ? ['生成预览','执行后台任务','制定计划'].map((name,i)=>({action:'create_child',parentId:product,name,selected:i===0})) :
        [{action:step===4||step===5?'switch':'continue',nodeId:step===4?jobs:preview}];
      return {actions,statusChanges:[]};
    }
    const input=payload(row.body);
    if (!input) return ['已登记','一、手动刷新。二、自动重建，提供立即回滚，不涉及发布。','按本地自动重建并保留回滚处理。','等待预览结果。','已切换工作。','已按当前约定处理。'][step];
    if (input.mode==='space') {
      if (!input.readResults && input.items.length) return {reads:[{kind:'source',id:input.items[0].sourceRefs[0],version:1}]};
      return {groups:[]};
    }
    if (input.mode==='time') {
      return {groups:input.items.map(i=>{
        const change=i.id===original.id;
        return { current:change?[item('updated',product,revised,[source])]:[],previous:[{id:i.id,version:i.version,nodeId:i.nodeId,
          action:change?'revise':'keep',refs:change?['updated']:[],reason:'核对原条件',parts:'保留接管要求',sourceRefs:[source],
          questionActions:i.questions.map(q=>({id:q.id,action:'keep',reason:'仍需检验'}))}] };
      })};
    }
    const e4=input.turns.flatMap(turn=>turn.sources).find(s=>s.text?.includes('选第二个'));
    if (!e4 || !input.duties.includes('match')) return {groups:[],matches:[]};
    if (!input.readResults) return {reads:[{kind:'candidate',id:matched.id,version:matched.version}]};
    source=e4.id;
    return {summaries:[{nodeId:preview,oneLine:'等待预览结果',status:'已选择临时预览',next:'',pending:[]}],
      groups:[{current:[item('local',preview,local,[input.background.sources[0].id,source])],previous:[]}],
      matches:[original,matched].map(({id,version})=>({id,version,sourceIds:[source],fact:'仅限本地可回滚',reason:'对照长任务'}))};
  }
  const f=await integratedFixture(t,row=>{
    const result=respond(row);
    trace.push({role:payload(row.body)?'learning':row.role,input:row.input ?? payload(row.body),request:row.body,response:result});
    return result;
  },{requestTimeoutMs:15000});
  const {runtime,repo}=f, s=runtime.episodes;
  s.now=()=>clock;
  await runtime.recover();
  const agent=await f.main('synthetic-preview');
  const report=()=>JSON.stringify({tasks:s.tasks.map(x=>[x.kind,x.status,x.error,x.unread]),
    jobs:repo.list('tree_jobs').map(j=>[j.role,j.status,j.error?.code]),calls:trace.map(x=>x.input?.mode ?? x.input?.duties ?? x.role)});

  const first=await f.turn(agent,'设计编辑器。计划可编辑，长任务须能接管，是否逐次审批还没定。');
  product=first.nodeIds[0]; assert.notEqual(product,repo.rootId(),report());
  step=1;
  const prior=await f.turn(agent,'给我两个预览更新方案。');
  preview=prior.nodeIds[0];
  jobs=repo.list('tree_nodes',n=>n.name==='执行后台任务')[0]?.id;
  plan=repo.list('tree_nodes',n=>n.name==='制定计划')[0]?.id;
  assert.ok(jobs && plan && preview!==product,report());
  s.boundary('compact',[product,preview]); await s.drain();
  const scope=freezeScope(repo,{purpose:'extract',batchId:'initial',nodeIds:[product,plan,jobs,preview],writableNodeIds:[product,plan,jobs,preview],
    cutoff:s.state.seq,resolveSource:runtime.resolveSource,sources:[{id:'first',version:1,ref:first.userSourceRefs[0]}]});
  const initial=commitGroup(repo,scope,{groupId:'given',previous:[],current:[
    item('I3',product,old,['first'],[question('a','可回滚是否足够'),question('b','何时必须介入')]),
    item('I2',jobs,'长任务须可接管',['first'],[question('c','哪些操作需要审批')]),
    item('I1',plan,'计划必须可编辑',['first'])]});
  assert.ok(initial.ok,initial.reason);
  [original,matched]=initial.items;
  const start=trace.length;
  step=2; await f.turn(agent,'选第二个，只限本地临时预览，因为能立即回滚。');
  clock=5000; step=3; await f.turn(agent,'接着做。');
  const current=trace.slice(start);
  assert.equal(current.filter(c=>c.input?.duties).length,0,report());
  const body=JSON.stringify(current.find(c=>!c.input)?.request ?? {});
  assert.ok(body.includes(old),report()); assert.doesNotMatch(body,/何时必须介入|长任务须可接管|计划必须可编辑/);
  clock=10000; step=4;
  const switchTurn=await f.turn(agent,'切换到后台任务。');
  assert.deepEqual(switchTurn.nodeIds,[jobs],report());
  await s.drain();
  assert.ok(s.tasks.some(t=>t.reason==='switch' && t.eventIds.length===2),report());
  assert.equal(trace.filter(c=>c.input?.mode==='time').length,1,report());
  assert.equal(trace.find(c=>c.input?.mode==='time').input.items.length,2);
  const live=learningView(repo,scope);
  assert.equal(runtime.builder.summary(repo.get('tree_nodes',preview))?.oneLine,'等待预览结果',report());
  assert.ok(live.some(i=>i.content===revised && i.version===2),report());
  assert.ok(live.some(i=>i.content===local),report());
  clock=30000;s.activity('foreground',true);s.activity('foreground',false);
  clock=629000;await s.drain(); assert.equal(trace.some(c=>c.input?.mode==='space'),false);
  clock=630000;await s.drain();
  const space=trace.filter(c=>c.input?.mode==='space');
  assert.ok(space.length===2 && space[1].input.readResults,report());
  assert.ok(space[0].input.items.some(i=>i.nodeId===plan));
  assert.ok(s.tasks.every(task=>task.status==='done'),report());
  step=5;await f.turn(agent,'再做一次本地临时预览');
  const final=JSON.stringify(trace.at(-1).request);
  assert.ok(final.includes(revised)&&final.includes(local)&&!final.includes(old)&&!final.includes('何时必须介入'),report());
  writeFileSync(join(process.env.EPISODE_EVIDENCE ?? f.root,'flow.json'),JSON.stringify({trace,report:JSON.parse(report()),tasks:s.tasks},null,2));
  t.diagnostic(report());
});
