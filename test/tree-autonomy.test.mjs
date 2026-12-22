import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup,done } from './fixtures/episode.mjs';
import { learningView,workView,commitGroup,freezeScope } from '../src/tree/cognition.mjs';
import { EpisodeScheduler } from '../src/tree/episode-scheduler.mjs';

const question={ref:'q',question:'是否涉及共享文件',choice:'决定预览方式'};
const item=(ref,nodeId,sourceRefs,extra={})=>({ref,nodeId,sourceRefs,content:ref,kind:'understanding',
  subject:'预览策略',reason:'合成记录',questions:[],sourceKind:'assistant_inferred',...extra});
const old=(r,action,refs,sourceRefs)=>({id:r.id,version:r.version,nodeId:r.nodeId,action,refs,
  sourceRefs,parts:'保留回滚',reason:'新的范围',questionActions:r.questions.map(q=>({id:q.id,
    action:['merge','split','disable'].includes(action)?'close':'keep',reason:'按新条件'}))});
const add=x=>({previous:[],current:[x]});
const match=(r,source)=>({id:r.id,version:r.version,fact:'离线可用',reason:'影响预览',sourceIds:[source]});
const id=({id,version})=>({id,version});
function observe(t,f,key,fn) {
  const calls=[];
  f.s.invoke=async ({input,prompt})=>{
    const output=await fn(input,prompt);
    calls.push({input,prompt,output});
    return output;
  };
  f.save=()=>{
    if (!process.env.EPISODE_EVIDENCE) return;
    const rows=['tree_item_versions','tree_cognition_receipts','tree_items'].map(k=>[k,f.repo.list(k)]);
    writeFileSync(join(process.env.EPISODE_EVIDENCE,key+'.json'),JSON.stringify({calls,tasks:f.s.tasks,...Object.fromEntries(rows)},null,2));
  };
  return calls;
}
const view=f=>learningView(f.repo,{nodeIds:[f.root,f.child],resolveSource:f.s.resolveSource});
function start(f) {
  f.s.initialize();
  f.s.record(f.turn('one','本地预览可以回滚'));
  f.s.record(f.turn('two','共享文件必须确认'));
  f.s.boundary('switch');
}
test('A1 extraction changes judgment and question together, time sees both versions and can use sibling evidence',async t=>{
  const f=setup(t),{s,seed,root,child,repo}=f;
  const a=seed(root,'早期做法'),b=seed(child,'共享条件');
  start(f);
  const calls=observe(t,f,'A1',i=>{
    if (!i.mode) {
      const source=i.existing.find(x=>x.id===a.id);
      const p=old(source,'revise',['new'],['one']);
      Object.assign(p.questionActions[0],{action:'revise',ref:'q'});
      return {groups:[{previous:[p],current:[item('new',root,['one'],{questions:[question]})]},
        add(item('独立有效',child,['two']))],matches:[match(a,'one'),match(b,'two')]};
    }
    const x=i.items.find(x=>x.id===a.id),y=i.items.find(x=>x.id===b.id);
    assert.equal(x.version,2);assert.equal(x.matchedVersion.content,'早期做法');
    assert.equal(x.questions[0].question,question.question);
    assert.ok(i.sources.some(r=>r.id==='two'));
    return {groups:[{previous:[old(x,'split',['local','shared'],['one','two'])],
      current:[item('local',root,['one']),item('shared',child,['two'],{basis:[id(x)]})]},
      {previous:[old(y,'keep',[],['two'])],current:[]}]};
  });
  await s.drain();f.save();done(s);
  assert.equal(calls.length,2);
  assert.equal(repo.get('tree_items',a.id).lifecycle,'withdrawn');
  assert.deepEqual(view(f).map(x=>x.content).sort(),['local','shared','共享条件','独立有效'].sort());
  assert.equal(repo.list('tree_item_versions',r=>r.itemId===a.id).length,2);
});
for (const mode of ['time','space']) test('A2 '+mode+' move, rewrite, change scope and retain original evidence',async t=>{
  const f=setup(t),{s,root,child,repo,clock,seed}=f;
  const a=seed(root,'原项');seed(child,'旁证');
  if(mode==='time')start(f);
  else {s.initialize();clock.ms=600000;}
  observe(t,f,'A2-'+mode,i=>{
    if(!i.mode)return {groups:[],matches:[match(a,'two')]};
    const x=i.items.find(r=>r.id===a.id),refs=mode==='time'?['two']:x.sourceRefs;
    return {groups:[{current:[item('局部新解释',child,refs,{subject:'新对象'})],previous:[old(x,'revise',['局部新解释'],refs)]}]};
  });
  await s.drain();f.save();done(s);
  const row=view(f).find(x=>x.id===a.id);
  assert.equal(row.version,2);assert.equal(row.nodeId,child);assert.equal(row.subject,'新对象');
  assert.equal(row.sourceRefs.length,mode==='time'?2:1);
  assert.equal(repo.list('tree_item_versions',x=>x.itemId===a.id).length,2);
  assert.ok(workView(repo,{nodeIds:[child]}).some(x=>x.content==='局部新解释' && !x.questions));
});
test('A3 space merge retains original versions and evidence, only live dependencies expire',async t=>{
  const f=setup(t),{s,root,child,repo,clock,seed}=f;
  seed(root,'起点');seed(child,'分支');const c=seed(root,'可变前提');
  s.initialize();clock.ms=600000;
  observe(t,f,'A3',i=>{
    const parents=i.items.filter(x=>x.id!==c.id),refs=parents[0].sourceRefs;
    return {groups:[{current:[item('合并',root,refs,{basis:i.items.map(id),dependsOn:[id(c)]})],
      previous:parents.map(x=>old(x,'merge',['合并'],refs))}]};
  });
  await s.drain();f.save();done(s);
  const record=repo.list('tree_item_versions',v=>v.content==='合并')[0];
  assert.equal(record.lineage.length,3);assert.equal(record.cognitionBasis.basis.length,1);
  assert.equal(view(f).length,2);
  const prior=view(f).find(x=>x.id===c.id);
  const scope=freezeScope(repo,{nodeIds:[root],rootId:root,purpose:'time',batchId:'later',cutoff:1,writableNodeIds:[root],
    sources:[{id:'old',ref:f.ref,version:1}],candidates:[id(prior)],resolveSource:f.s.resolveSource});
  const retired=commitGroup(repo,scope,{groupId:'D',current:[],previous:[old(prior,'disable',[],['old'])]});assert.ok(retired.ok,retired.reason);
  assert.equal(view(f).length,0);
  assert.equal(workView(repo,{nodeIds:[root]}).length,0);
  assert.equal(repo.list('tree_item_versions').length,4);
});
for(const withdraw of [false,true]) test('A4 independent commits survive, model reopens original and '+(withdraw?'withdraws':'corrects'),async t=>{
  const f=setup(t),{s,child,repo}=f;start(f);
  const calls=observe(t,f,'A4-'+withdraw,i=>{
    if(i.stage!=='reconsider')return {groups:[add(item('通过',child,['one'])),
      {previous:[],current:[item('配套',child,['one']),item('待核',child,['missing'])]}]};
    assert.equal(i.reason,'unseen-evidence');assert.equal(i.proposal.current.length,2);
    assert.deepEqual(view(f).map(x=>x.content),['通过']);
    if(!i.readResults)return {reads:[{kind:'source',id:'two',version:1}]};
    assert.equal(i.readResults[0].value.text,'共享文件必须确认');
    return withdraw?{groups:[],withdraw:'原件不足'}:{groups:[{previous:[],current:[
      item('配套',child,['one']),item('修正',child,['two'])]}]};
  });
  await s.drain();f.save();done(s);
  assert.equal(calls.length,3);assert.equal(s.tasks[0].corrections.length,1);
  assert.equal(view(f).length,withdraw?1:3);assert.equal(repo.list('tree_cognition_receipts').length,withdraw?1:2);
});
for(const fault of ['missing','duplicate','question','unknown-version']) test('A5 '+fault+' returns to model without losing another group',async t=>{
  const f=setup(t),{s,seed,root,child,repo}=f;
  const a=seed(root,'甲'),b=seed(child,'乙');start(f);
  const calls=observe(t,f,'A5-'+fault,i=>{
    if (!i.mode)return {groups:[],matches:[match(a,'one'),match(b,'two')]};
    const x=i.items.find(v=>v.id===a.id),y=i.items.find(v=>v.id===b.id);
    const keep={current:[],previous:[old(x,'keep',[],['two'])]};
    if(i.stage==='reconsider') {
      assert.equal(repo.list('tree_cognition_receipts').length,3);
      if (fault==='duplicate') assert.equal(i.conflicts.length,2);
      if (fault==='missing')assert.equal(i.required.id,a.id);
      return {groups:[keep]};
    }
    const good={current:[],previous:[old(y,'keep',[],['two'])]};
    if(fault==='missing')return {groups:[good]};
    if(fault==='duplicate')return {groups:[keep,good,{current:[],previous:[old(x,'disable',[],['one'])]}]};
    if(fault==='question')keep.previous[0].questionActions=[];
    if(fault==='unknown-version')keep.previous[0].version=77;
    return {groups:[keep,good]};
  });
  await s.drain();f.save();done(s);
  assert.equal(calls.length,3);
  assert.equal(repo.list('tree_cognition_receipts').length,4);
  assert.equal(s.tasks.find(x=>x.kind==='time').corrections.length,1);
  assert.equal(view(f).length,2);
});
test('A6 restart returns only the uncommitted proposal, permissions are rechecked',async t=>{
  const f=setup(t),{s,child,config,repo}=f;start(f);
  observe(t,f,'A6',i=>{
    if (i.stage==='reconsider') throw Object.assign(new Error('interrupted'),{code:'interrupted'});
    return {groups:[add(item('写入',child,['one'])),add(item('未决',child,['wrong']))]};
  });
  await s.drain();const task=s.tasks[0];assert.equal(task.status,'failed');
  assert.equal(task.submission.queue.length,1);
  let calls=0;
  const next=new EpisodeScheduler({...config,allow:r=>r.id!=='one',invoke:async()=>{calls++;}});
  next.initialize();next.retry(task.id);await next.drain();
  assert.equal(calls,0);assert.equal(next.tasks[0].status,'failed');
  const again=new EpisodeScheduler({...config,invoke:async({input})=>{
    calls++;assert.equal(input.stage,'reconsider');assert.equal(input.proposal.current[0].ref,'未决');
    return {groups:[add(item('补交',child,['two']))]};
  }});
  again.initialize();again.retry(task.id);await again.drain();done(again);
  assert.equal(calls,1);assert.equal(repo.list('tree_cognition_receipts').length,2);
  f.s=again;f.save();
});
test('A7 explicit live dependency on a retiring version rolls back the entire merge',async t=>{
  const f=setup(t),{s,root,child,seed,clock}=f;
  seed(root,'判断一');seed(child,'判断二');s.initialize();clock.ms=600000;
  const calls=observe(t,f,'A7',i=>{
    if(i.stage==='reconsider'){
      assert.equal(i.reason,'STALE_BASIS');assert.equal(view(f).length,2);
      return {groups:[],withdraw:'前提不能退出'};
    }
    const refs=i.items[0].sourceRefs;
    return {groups:[{current:[item('替代项',root,refs,{dependsOn:i.items.map(id)})],
      previous:i.items.map(x=>old(x,'merge',['替代项'],refs))}]};
  });
  await s.drain();f.save();done(s);
  assert.equal(calls.length,2);assert.equal(view(f).length,2);
  assert.ok(view(f).every(x=>x.questions.length===1));
});
test('A8 invented source cannot become evidence by repeating it',async t=>{
  const f=setup(t),{s,child,repo}=f;start(f);
  const calls=observe(t,f,'A8',()=>({groups:[add(item('无依据',child,['missing']))]}));
  await s.drain();f.save();
  assert.equal(s.tasks[0].status,'failed');assert.equal(s.tasks[0].error,'rejected');
  assert.equal(calls.length,2);assert.equal(repo.list('tree_item_versions').length,0);
});
test('A10 a competing committed version is shown alongside the old judgment before a new decision',async t=>{
  const f=setup(t),{s,root,seed,repo}=f;
  const a=seed(root,'原判断');start(f);
  const {runResearch}=await import('../src/tree/cognition-inquiry.mjs');
  s.research=async options=>{
    const report=await runResearch(options);
    const prior=view(f)[0];
    const group={groupId:'competing',previous:[old(prior,'revise',['v2'],['one'])],
      current:[item('v2',root,['one'])]};
    const changed=commitGroup(repo,{...options.scope,batchId:'competing-batch'},group);
    assert.ok(changed.ok,changed.reason);
    return report;
  };
  const calls=observe(t,f,'A10',i=>{
    if(!i.mode)return {groups:[],matches:[match(a,'one')]};
    const x=i.items[0];
    if(i.stage==='reconsider'){
      assert.equal(i.originals[0].content,'原判断');assert.equal(i.items[0].content,'v2');
      assert.equal(i.reason,'VERSION_CONFLICT');
      return {groups:[{current:[item('重新核对后的判断',root,['one'])],
        previous:[old(x,'revise',['重新核对后的判断'],['one'])]}]};
    }
    return {groups:[{current:[item('过期输出',root,['one'])],previous:[old(x,'revise',['过期输出'],['one'])]}]};
  });
  await s.drain();f.save();done(s);
  assert.equal(calls.length,3);assert.equal(view(f)[0].version,3);
  assert.equal(view(f)[0].content,'重新核对后的判断');
  assert.equal(repo.list('tree_item_versions',r=>r.content==='过期输出').length,0);
});
test('A11 time repair can request an authorized original outside the initial packet',async t=>{
  const f=setup(t),{s,root,seed,child}=f;
  const a=seed(root,'原判断');s.initialize();
  s.record(f.turn('earlier','另一次预览的例外',{nodeIds:[root],ancestorPaths:[[f.repo.rootId(),root]]}),true);
  start(f);
  const calls=observe(t,f,'A11',i=>{
    if(!i.mode)return {groups:[],matches:[match(a,'one')]};
    if(i.stage!=='reconsider'){
      assert.ok(!i.sources.some(x=>x.id==='earlier'));
      return {groups:[{current:[],previous:[old(i.items[0],'keep',[],['earlier'])]}]};
    }
    if(!i.readResults)return {reads:[{kind:'history',id:root,version:i.goals.find(g=>g.id===root).revision}]};
    if(i.readResults.length===1){
      assert.ok(i.readResults[0].value.some(x=>x.id==='earlier'));
      return {reads:[{kind:'source',id:'earlier',version:1}]};
    }
    assert.equal(i.readResults[1].value.text,'另一次预览的例外');
    return {groups:[{current:[item('新例外',child,['earlier'])],previous:[old(i.items[0],'revise',['新例外'],['earlier'])]}]};
  });
  await s.drain();f.save();done(s);
  assert.equal(calls.length,5);assert.equal(view(f)[0].content,'新例外');
});
test('A12 matching retains valid facts while a bad identifier returns to the model',async t=>{
  const f=setup(t),{s,seed,root,child}=f;
  const a=seed(root,'甲'),b=seed(child,'乙');start(f);
  const calls=observe(t,f,'A12',i=>{
    if(i.mode)return {groups:i.items.map(x=>({current:[],previous:[old(x,'keep',[],['one'])]}))};
    if(i.reconsiderMatches){
      assert.deepEqual(i.duties,['match']);
      assert.equal(i.reconsiderMatches.length,1);
      assert.equal(s.tasks[0].hits[0].id,a.id);
      return {matches:[match(b,'two')]};
    }
    return {groups:[],matches:[match(a,'one'),match({...b,id:'absent'},'two')]};
  });
  await s.drain();f.save();done(s);
  assert.equal(calls.length,3);assert.equal(s.tasks[0].hits.length,2);
  assert.equal(s.tasks.find(x=>x.kind==='time').matches.length,2);
});
