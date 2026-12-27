import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './fixtures/episode.mjs';
import { EpisodeScheduler } from '../src/tree/episode-scheduler.mjs';
import { freezeScope, commitGroup } from '../src/tree/cognition.mjs';

import { measureEpisode, projected } from '../src/tree/episode-capacity.mjs';

function scenario(t) {
  const f = setup(t);
  const {repo,root,config,s,clock} = f;
  const fact = (ref,content,sourceRefs) => ({ref,content,sourceRefs,nodeId:root,
    subject:'讨论方式',kind:'fact',sourceKind:'user_expressed',reason:'用户原话',questions:[]});
  function add(key,content) {
    const scope=freezeScope(repo,{purpose:'extract',nodeIds:[root],writableNodeIds:[root],
      sources:[{id:key,version:1,ref:f.source(content)}],batchId:key,cutoff:0,resolveSource:config.resolveSource});
    const result=commitGroup(repo,scope,{groupId:key,previous:[],current:[fact(key,content,[key])]});
    assert.ok(result.ok,result.reason);
    return result.items[0].id;
  }
  const id=add('original','这次先讨论');
  const draft = sourceRefs => ({
    previous:[{id,version:1,nodeId:root,action:'revise',reason:'修订',sourceRefs,
      parts:'收窄',refs:['new'],questionActions:[]}],
    current:[fact('new','只讨论这份稿件',sourceRefs)]
  });
  const seen=[], corrections=[];
  let rejected;
  config.invoke=async ({input})=>{
    if (input.stage==='reconsider') {
      corrections.push(input.reason);
      return {groups:[rejected]};
    }
    assert.equal(input.mode,'space');
    seen.push(input);
    if (input.stage==='part') return {findings:[]};
    const old=input.items.find(i=>i.id===id);
    if (!old) return {groups:[]};
    const fresh=input.items.find(i=>i.content==='仅限这份稿件');
    if (fresh) return {groups:[draft(fresh.sourceRefs)]};
    if (rejected) return {groups:[]};
    rejected=draft(old.sourceRefs);
    const valid={previous:[],current:[{...fact('ok','独立推断',old.sourceRefs),
      subject:'协作',kind:'understanding',sourceKind:'assistant_inferred'}]};
    return {groups:[valid,rejected]};
  };
  s.invoke=config.invoke;
  s.initialize();
  for (let i=0;i<3;i++) f.seed(root,'经验'+i);
  async function idle(scheduler=s) {
    scheduler.activity('a',true);
    scheduler.activity('a',false);
    clock.ms+=600001;
    await scheduler.drain();
  }
  return {...f,seen,corrections,add,idle,id,
    version:()=>repo.get('tree_items',id).activeVersion,
    copies:()=>repo.list('tree_item_versions',v=>v.content==='独立推断').length};
}

for (const rename of [false,true]) test('space isolates a rejected edit, new user evidence can revise it, rename='+rename,async t=>{
  const f=scenario(t), {s,root}=f;
  await f.idle();
  const first=s.tasks[0];
  assert.equal(first.status,'deferred',JSON.stringify(first.unread));
  assert.equal(first.unread[0].reason,'SOURCE_REQUIRED');
  assert.equal(s.state.researchState,'deferred');
  assert.equal(Object.keys(first.committed).length,1);
  assert.equal(f.version(),1);
  assert.equal(s.retry(first.id),false);
  await f.idle();
  assert.equal(f.seen.length,1);
  if (rename) {
    f.asModel('main',[root]);
    f.tree.renameGoal(f.cmd({nodeId:root,name:'新目标',sourceRefs:[f.ref]},f.expected('tree_nodes',root)));
  }
  f.seed(root,'另一项');
  f.seed(f.other,'另一目标');
  await f.idle();
  assert.equal(f.seen.length,3);
  assert.equal(f.version(),1);
  f.add('later','仅限这份稿件');
  const next=new EpisodeScheduler(f.config);
  next.initialize();
  await f.idle(next);
  assert.equal(f.version(),2,JSON.stringify(next.tasks.map(x=>[x.error,x.unread])));
  assert.equal(f.copies(),1);
  assert.deepEqual(f.corrections,['SOURCE_REQUIRED']);
  assert.equal(next.state.pending.length,0);
  assert.ok(next.tasks.some(x=>x.rootId===f.other && x.status==='done'));
  assert.equal(next.tasks.find(x=>x.id===first.id).status,'deferred');
});

// Emulate a stored rejection written before deferred groups were supported.
// The rest of the scheduler, correction, persistence and receipts run normally.
async function legacy(t,rename=false) {
  const f=scenario(t);
  f.s.deferSpace=()=>false;
  await f.idle();
  assert.equal(f.s.tasks[0].status,'failed');
  if (rename) {
    f.asModel('main',[f.root]);
    f.tree.renameGoal(f.cmd({nodeId:f.root,name:'新的名称',sourceRefs:[f.ref]},f.expected('tree_nodes',f.root)));
  }
  return f;
}

test('restart recovers 114 later changes, without treating the first three as approved',async t=>{
  const f=await legacy(t,true);
  // One structural change above and 113 extractions.
  for(let i=0;i<23;i++) {
    for(let j=0;j<(i<21?5:4);j++) f.seed(f.root,'后续'+i+'-'+j);
    await f.idle();
  }
  const before=f.s.tasks[0];
  assert.equal(before.retries,23);
  assert.equal(before.unread[0].reason,'STALE_PATH');
  assert.equal(before.changes.length,3);
  assert.equal(f.s.state.pending.length,117);
  const later=f.s.state.pending.slice(3);
  // Use the runtime planner with a declared window. The bare fixture has
  // no model and defaults to a byte upper bound for an unknown window.
  const model={contextWindow:272000,maxTokens:4096};
  const next=new EpisodeScheduler({...f.config,
    capacity:packet=>measureEpisode(model,projected(model,packet))});
  next.initialize();
  assert.deepEqual(next.state.pending,later);
  const held=next.tasks.find(x=>x.id===before.id);
  assert.equal(held.status,'deferred');
  assert.deepEqual(held.committed,before.committed);
  assert.deepEqual(held.unread,before.unread);
  assert.deepEqual(held.submission,before.submission);
  await next.drain();
  const fresh=next.tasks.find(x=>x.id!==held.id);
  assert.deepEqual(fresh.changes,later);
  assert.equal(fresh.status,'done',fresh.error);
  assert.equal(f.seen.at(-1).changes.length,114);
  assert.equal(next.state.pending.length,0);
  assert.equal(f.copies(),1);
  assert.equal(f.version(),1);
  const n=f.seen.length;
  const again=new EpisodeScheduler(f.config);
  again.initialize();
  await again.drain();
  assert.equal(f.seen.length,n);
});

test('recovered backlog uses current read permissions and waits for idle',async t=>{
  const f=await legacy(t);
  f.seed(f.root,'已授权的新材料');
  await f.idle();
  const next=new EpisodeScheduler({...f.config,allow:q=>q.id!==f.id});
  next.initialize();
  next.activity('busy',true);
  await next.drain();
  assert.equal(f.seen.length,1);
  next.activity('busy',false);
  f.clock.ms+=600001;
  await next.drain();
  assert.equal(f.seen.length,2);
  assert.ok(!f.seen.at(-1).items.some(x=>x.id===f.id));
  assert.doesNotMatch(JSON.stringify(f.seen.at(-1)),/只讨论这份稿件|这次先讨论/);
  assert.equal(f.version(),1);
});

test('do not reopen or bypass a frozen task whose request is unsettled',async t=>{
  const f=await legacy(t);
  f.seed(f.root,'更多材料');
  await f.idle();
  const prior=f.s.tasks[0], queue=f.s.state.pending;
  const original=f.repo.list.bind(f.repo);
  f.repo.list=(kind,filter)=>{
    const result=original(kind,filter);
    const job={trigger:{taskId:prior.id},status:'unknown'};
    if (kind==='tree_jobs' && (!filter || filter(job))) return [...result,job];
    return result;
  };
  const next=new EpisodeScheduler(f.config);
  next.initialize();
  assert.equal(next.retry(prior.id),false);
  await f.idle(next);
  assert.equal(next.tasks[0].status,'failed');
  assert.deepEqual(next.state.pending,queue);
  assert.equal(f.seen.length,1);
});

test('successive independent rejections do not spin or suppress future work',async t=>{
  const f=scenario(t);
  await f.idle();
  const first=f.s.tasks[0];
  const proposal=first.unread[0].group;
  f.s.invoke=async()=>({groups:[proposal]});
  f.seed(f.root,'新工作');
  await f.idle();
  assert.equal(f.s.tasks.filter(x=>x.status==='deferred').length,2);
  await f.idle();
  assert.equal(f.s.tasks.length,2);
  f.s.invoke=f.config.invoke;
  f.add('clarify','仅限这份稿件');
  await f.idle();
  assert.equal(f.version(),2);
  assert.equal(f.copies(),1);
  assert.equal(f.s.state.pending.length,0);
});

test('failed deferral rolls back both task and pending changes before restart',async t=>{
  const f=await legacy(t);
  const before=f.s.state.pending;
  const save=f.repo.save;
  f.repo.save=function(kind,...args) {
    if (kind==='tree_episode_state') throw Error('storage unavailable');
    return save.call(this,kind,...args);
  };
  assert.throws(()=>new EpisodeScheduler(f.config).initialize(),/storage unavailable/);
  f.repo.save=save;
  assert.equal(f.s.tasks[0].status,'failed');
  assert.deepEqual(f.s.state.pending,before);
  const recovered=new EpisodeScheduler(f.config);
  recovered.initialize();
  assert.equal(recovered.tasks[0].status,'deferred');
  assert.equal(recovered.state.pending.length,0);
  assert.equal(f.copies(),1);
});

test('a different failure in the same submission retains the retry boundary',async t=>{
  const f=await legacy(t);
  const task=f.s.tasks[0];
  const submission=structuredClone(task.submission);
  submission.queue.push({...submission.queue[0],reason:'REPLAY_CONFLICT'});
  f.s.patch(task,{submission});
  const next=new EpisodeScheduler(f.config);
  next.initialize();
  assert.equal(next.tasks[0].status,'failed');
  assert.equal(next.state.pending.length,3);
});

test('unavailable capacity keeps later work pending, separate from the held decision',async t=>{
  const f=await legacy(t);
  f.seed(f.root,'后续变更');
  await f.idle();
  const recovered=new EpisodeScheduler({...f.config,maxBytes:1});
  recovered.initialize();
  await recovered.drain();
  assert.equal(recovered.tasks.filter(x=>x.status==='deferred').length,1);
  assert.equal(recovered.tasks.find(x=>x.status==='failed').error,'item-capacity');
  assert.equal(recovered.state.researchState,'blocked');
  assert.equal(recovered.state.pending.length,1);
  assert.equal(f.seen.length,1);
});
