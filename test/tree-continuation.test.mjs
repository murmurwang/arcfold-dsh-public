import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup,done } from './fixtures/episode.mjs';
import { EpisodeScheduler } from '../src/tree/episode-scheduler.mjs';
import { measureEpisode,projected } from '../src/tree/episode-capacity.mjs';
import { freezeScope,commitGroup } from '../src/tree/cognition.mjs';
import { TreeRuntime } from '../src/tree/runtime.mjs';
import { nativeFixture } from './fixtures/tree-model/native.mjs';
import { digest } from '../src/tree/contracts.mjs';
const save=(id,x)=>{
  if (process.env.EPISODE_EVIDENCE) writeFileSync(join(process.env.EPISODE_EVIDENCE,id+'.json'),JSON.stringify(x,null,2));
};
const config={model:'gpt-6.3-astra',provider:'chatgpt-plan-synthetic',contextWindow:272000,maxTokens:8192,
  reasoningEffort:'medium',cwd:'/synthetic/isolated'};
const bytes=x=>Buffer.byteLength(JSON.stringify(x));
const candidate=({id,version})=>({id,version,kind:'candidate'});
const source=({id})=>({id,kind:'source',version:1});
const history=i=>({kind:'history',id:i.rootId,version:i.goals.find(g=>g.id===i.rootId).revision});
const final=i=>({groups:i.items.map(x=>({current:[],previous:[{id:x.id,version:x.version,nodeId:x.nodeId,
  action:'keep',reason:'只适用原条件',parts:'保留原判断',refs:[],sourceRefs:[x.facts[0].id],
  questionActions:x.questions.map(q=>({id:q.id,action:'keep',reason:'新条件未覆盖'}))}]}))});
const review=i=>({findings:i.readResults.map(r=>({
  judgment:r.value.text?.includes('例外')?'反例：例外不自动执行':'先前条件成立，待对照',
  itemIds:r.kind==='candidate'?[r.id]:[],sourceRefs:r.kind==='source'?[r.id]:[]
}))});
function trace(s,fn) {
  const calls=[];
  s.invoke=async ({input,prompt,key})=>{
    const row={input,prompt,key,bytes:bytes({input,prompt})};
    calls.push(row);
    row.output=await fn(input,prompt);
    return row.output;
  };
  return calls;
}
function evidence(f,calls) {
  return {calls,tasks:f.s.tasks,receipts:f.repo.list('tree_cognition_receipts'),
    versions:f.repo.list('tree_item_versions'),items:f.repo.list('tree_items'),state:f.s.state};
}
test('R1 actual adapter projection, output reserve, tools and unknown-window fallback',()=>{
  const large=projected(config,{prompt:'系统 system',input:{text:'中文 word '.repeat(11000)}});
  const small=projected(config,{prompt:'instructions',input:{text:'user'}});
  small.tools=[{name:'explain',description:'长工具说明 abc '.repeat(2400),parameters:{type:'object',properties:{}}}];
  const yes=measureEpisode(config,large),no=measureEpisode({...config,contextWindow:9000},small);
  assert.ok(yes.ok && yes.bodyBytes>96000);
  assert.ok(!no.ok && no.bodyBytes<96000 && no.inputLimit===808);
  const unknown=measureEpisode({...config,contextWindow:null},large);
  assert.ok(!unknown.ok && unknown.unknownWindow);
  const exact=measureEpisode(config,small,{count:()=>config.contextWindow-config.maxTokens});
  assert.ok(exact.ok);
  assert.equal(measureEpisode(config,small,{count:()=>exact.input+1}).excessTokens,1);
  save('R1',{large,small,yes,no,unknown,exact});
});
function seedWork(t,mode,n) {
  const f=setup(t),{s,seed,turn,root,child}=f;
  f.first=seed(root,'共同判断');f.second=seed(child,'另一项');
  s.initialize();
  for(let i=1;i<=n;i++) s.record(turn('history-'+i,'合成工作 '+i+' 条件 evidence '.repeat(525)+
    (i===n?'例外：离线时禁止自动执行。':'可自动执行。'),{nodeIds:[root],ancestorPaths:[[f.repo.rootId(),root]]}),true);
  if (mode==='time') {
    for (const id of ['shared','own1','own2']) s.record(turn(id,'本次事实 '+id));
    s.boundary('switch',[child]);
  } else f.clock.ms=600000;
  return f;
}
const match=i=>({groups:[],matches:i.items.map(({id,version},n)=>({id,version,sourceIds:['shared','own'+(n+1)],fact:'实际发生',reason:'对照'}))});
for (const mode of ['time','space']) for (const direct of mode==='time'?[true,false]:[false])
for (const limit of [38000,240000]) test('R2/R3 '+mode+' '+(direct?'first':'second')+' '+limit,async t=>{
  const n=mode==='time'?8:12;
  const f=seedWork(t,mode,n),{s,repo}=f;
  s.maxBytes=limit;
  const before=repo.list('tree_cognition_receipts').length;
  const sent=new Set();
  let reread=false;
  const calls=trace(s,(i,prompt)=>{
    if (!i.mode) return match(i);
    assert.equal(repo.list('tree_cognition_receipts').length,before);
    assert.equal(i.items.length,2);
    const reads=i.readResults ?? [];
    for (const r of reads) if (r.kind==='source') sent.add(r.id);
    if (i.stage==='review') {
      assert.doesNotMatch(prompt,/交付 groups 数组/);
      return review(i);
    }
    if (!i.review && !reads.length) return {reads:direct?
      Array.from({length:n},(_,k)=>source({id:'history-'+(k+1)})):[history(i)]};
    if (!i.review && reads.length===1) return {reads:reads[0].value.map(source)};
    assert.equal(sent.size,n);
    if (i.review) {
      assert.match(JSON.stringify(i),/反例|例外：离线/);
      if (!reread) {reread=true;return {reads:[source({id:'history-1'})]};}
      assert.ok(reads.some(r=>r.id==='history-1'));
    } else assert.match(reads.at(-1).value.text,/例外/);
    return mode==='space'?{groups:[]}:final(i);
  });
  await s.drain();
  save((mode==='time'?'R2':'R3')+'-'+(direct?'first':'second')+'-'+limit,evidence(f,calls));
  done(s);
  assert.equal(sent.size,n);
  assert.equal(calls.some(c=>c.input.stage==='review'),limit===38000);
  assert.ok(calls.every(c=>c.bytes<=limit));
  assert.equal(repo.list('tree_cognition_receipts').length,before+(mode==='time'?2:0));
  assert.equal(repo.list('tree_item_versions').length,2);
  if(mode==='time'){
    const items=calls.find(c=>c.input.mode==='time').input.items;
    assert.deepEqual(items.map(x=>x.facts.map(y=>y.id)),[['shared','own1'],['shared','own2']]);
  }
});

test('R3 initial tree split covers every A/B before one synthesis',async t=>{
  const f=setup(t),{s,seed,root,clock}=f;
  const ids=Array.from({length:20},(_,i)=>seed(root,'第'+i+'项'+'中文'.repeat(120)).id);
  s.initialize();clock.ms=600000;s.maxBytes=24000;
  const calls=trace(s,i=>{
    if(i.stage==='part') {
      for(const x of i.items) assert.ok(x.questions.length && x.content);
      return {findings:[{judgment:'条件不同',itemIds:[],sourceRefs:[]}]};
    }
    assert.equal(i.stage,'synthesis');
    return {groups:[]};
  });
  await s.drain();save('R3-initial',evidence(f,calls));done(s);
  assert.deepEqual(new Set(calls.flatMap(c=>c.input.items.map(x=>x.id))),new Set(ids));
  assert.equal(calls.filter(c=>c.input.stage==='synthesis').length,1);
});
for (const revoked of [false,true]) test('R4 restart after first review, revoked='+revoked,async t=>{
  const f=seedWork(t,'space',12),{s,repo}=f;
  s.maxBytes=38000;
  let reviews=0;
  const calls=trace(s,i=>{
    if(i.stage==='review'){
      if(++reviews===2) throw Error('simulated interruption');
      return review(i);
    }
    if(!i.readResults) return {reads:[history(i)]};
    return {reads:i.readResults[0].value.map(source)};
  });
  await s.drain();
  const task=s.tasks.find(x=>x.kind==='space');
  assert.equal(task.status,'failed');
  const next=f.s=new EpisodeScheduler({...f.config,maxBytes:38000,
    allow:q=>!(revoked && q.id==='history-1')});
  const after=trace(next,i=>{
    assert.doesNotMatch(JSON.stringify(i),/合成工作 1 条件/);
    if(i.stage==='review') return review(i);
    assert.ok(i.review.length);
    return {groups:[]};
  });
  next.initialize();next.retry(task.id);await next.drain();
  save('R4-'+revoked,{...evidence(f,calls),after});
  if (revoked) {
    assert.equal(next.tasks.find(x=>x.id===task.id).status,'failed');
    assert.equal(after.length,0);
  } else {
    done(next);assert.equal(after[0].key,calls.at(-1).key);
    assert.equal(after.filter(c=>c.input.stage==='synthesis').length,1);
  }
  assert.equal(repo.list('tree_item_versions').length,2);
});
test('R4 indivisible original reports measured excess and retains queue',async t=>{
  const f=seedWork(t,'space',2),{s}=f;
  s.maxBytes=14000;
  const calls=trace(s,i=>({reads:[source({id:'history-1'})]}));
  await s.drain();save('R4-unit',evidence(f,calls));
  const task=s.tasks[0];assert.equal(task.error,'read-capacity');
  assert.ok(task.checkpoint.blocked.capacity.excessBytes>0);
  assert.equal(task.unread[0].id,'history-1');
  assert.equal(calls.length,1);
});
test('R5 boundary six survives later rename, new ids and late evidence on restart',async t=>{
  const f=setup(t),{s,turn,child,root,seed,repo,create,jobs}=f;
  const target=seed(root,'OLD-TARGET'), reference=seed(jobs,'OLD-REFERENCE');
  s.initialize();
  for(let i=1;i<=6;i++) s.record(turn('e'+i,'old '+i),i!==6);
  s.boundary('switch',[child]);
  const node=repo.get('tree_nodes',jobs);
  repo.transaction(()=>repo.save('tree_nodes',{...node,name:'FUTURE-RENAME'},node.revision));
  s.record(turn('future7','FUTURE-TOOL'));
  const late=create('FUTURE-GOAL',root), newer=seed(late,'FUTURE-ITEM',7);
  s.record(turn('future8','FUTURE-CORRECTION'));s.record(turn('future9','FUTURE-9'));
  const next=f.s=new EpisodeScheduler(f.config);next.initialize();
  const calls=trace(next,i=>{
    if(i.cutoff>6) return {groups:[],matches:[]};
    assert.doesNotMatch(JSON.stringify(i),new RegExp('FUTURE|'+late+'|'+newer.id));
    if (!i.mode) return {groups:[],matches:[{id:target.id,version:1,sourceIds:['e6'],reason:'比较',fact:'old'}]};
    assert.equal(i.goals.find(g=>g.id===jobs).name,'后台');
    if(!i.readResults)return {reads:[candidate(reference),history(i)]};
    assert.equal(i.readResults[0].value.content,'OLD-REFERENCE');
    return final(i);
  });
  await next.drain();done(next);
  assert.equal(calls.length,3);
  next.boundary('switch',[child]);await next.drain();done(next);
  assert.match(JSON.stringify(calls.at(-1).input),/FUTURE-ITEM/);
  save('R5',evidence(f,calls));
});
test('R6 independent groups retain success and retry rejected group without invoking model',async t=>{
  const f=setup(t),{s,child,turn,repo}=f;
  s.initialize();s.record(turn('one','两个独立事实'));s.boundary('switch');
  const calls=trace(s,()=>({groups:['first','second'].map(ref=>({previous:[],current:[{ref,nodeId:child,kind:'understanding',
    sourceKind:'assistant_inferred',subject:ref,sourceRefs:['one'],reason:'合成',content:ref,questions:[]}]}))}));
  const original=repo.save;
  repo.save=function(k,r,...rest) {
    if(k==='tree_item_versions' && r.content==='second')throw Error('simulated disk failure');
    return original.call(this,k,r,...rest);
  };
  await s.drain();repo.save=original;
  const failed=s.tasks[0];assert.equal(failed.error,'rejected');
  const receipts=repo.list('tree_cognition_receipts');assert.equal(receipts.length,1);
  s.retry(failed.id);await s.drain();done(s);
  assert.equal(calls.length,1);assert.equal(repo.list('tree_item_versions').length,2);
  save('R6-groups',{...evidence(f,calls),failed,receipts});
});
test('R7 dynamic episode candidate reads keep extraction separate from matching',async t=>{
  const f=setup(t),{s,jobs,seed,turn}=f;
  for(let j=0;j<12;j++)seed(jobs,'议题'+j+'中'.repeat(230));
  s.initialize();s.maxBytes=27000;s.record(turn('now','本地工作'));
  const calls=trace(s,i=>{
    if(i.stage==='review')return review(i);
    if(i.review)return {groups:[],matches:[]};
    return {reads:i.directory.map(candidate)};
  });
  s.boundary('switch');await s.drain();save('R7-dynamic',evidence(f,calls));done(s);
  assert.ok(calls.some(c=>c.input.stage==='review'));
  assert.equal(new Set(calls.flatMap(c=>c.input.readResults?.map(r=>r.id)??[])).size,12);
  assert.ok(s.tasks[0].matchedAll && s.tasks[0].extracted);
});

async function native(t,script) {
  const f=await nativeFixture(t,script);
  const config={...f.enqueue('attribution').modelConfig,contextWindow:128000};
  const runtime=new TreeRuntime({repository:f.repo,host:f.ctx,jobs:f.jobs,owner:f.owner,
    modelConfig:()=>config,defineTool:x=>x,createUserMessage:x=>x});
  return {...f,runtime,config};
}
test('R6 real owner reconciliation, disjoint work, no retry on missing receipt',async t=>{
  const f=await native(t,()=>({groups:[]}));
  const {repo,runtime,owner,requests}=f;
  const root=repo.rootId();
  const {TreeService}=await import('../src/tree/tree.mjs');
  const ref={sessionId:'fixture',seq:1,sha256:digest('synthetic')};
  const tree=new TreeService({repository:repo,context:()=>({actor:{kind:'user',id:repo.userId}}),
    resolveSource:()=>({text:'fixture',sha256:ref.sha256,role:'user',origin:'user'})});
  const ids=tree.applyAttribution({requestId:'synthetic',expected:{},input:{sessionId:'fixture',nativeTurn:1,
    sourceRefs:[ref],userSourceRefs:[ref],actions:[{action:'create',name:'共同工作'}],statusChanges:[]}}).result.nodeIds;
  const parent=ids[0];
  const nodes=tree.applyAttribution({requestId:'branches',expected:{},input:{sessionId:'fixture',nativeTurn:2,
    sourceRefs:[ref],userSourceRefs:[ref],actions:['左','右'].map(name=>({action:'create_child',parentId:parent,name})),statusChanges:[]}}).result.nodeIds;
  const children=repo.list('tree_nodes',n=>n.parentId===parent).map(n=>n.id);
  assert.equal(children.length,2);
  function packet(key,branch) {
    const scope=freezeScope(repo,{purpose:'time',rootId:parent,nodeIds:[parent,branch],writableNodeIds:[branch],
      cutoff:1,batchId:key,sources:[],candidates:[]});
    return {scope,input:{stage:'whole',goals:[{id:branch}]},taskId:key,key,prompt:'Return groups.'};
  }
  const run=(k,b)=>runtime.invokeEpisode(packet(k,children[b]));
  const lookup=owner.ledgerLookup;
  owner.ledgerLookup=()=>null;
  await assert.rejects(run('unknown',0));
  const unknown=repo.list('tree_jobs',j=>j.status==='unknown');
  assert.equal(unknown.length,1);
  owner.ledgerLookup=lookup;
  await assert.rejects(run('unknown',0),{code:'RESULT_UNKNOWN'});
  await assert.rejects(run('dependent',0),{code:'LEARNING_UNKNOWN'});
  await run('independent',1);
  assert.equal(requests.length,2);
  await owner.recover();
  await run('unknown',0);assert.equal(requests.length,2);
  await run('dependent',0);assert.equal(requests.length,3);
  const apply=owner.applyResult;
  owner.applyResult=()=>{throw Error('disk stopped after validation');};
  await assert.rejects(run('durable',0));owner.applyResult=apply;
  assert.equal(repo.list('tree_jobs',j=>j.status==='validated').length,1);
  await owner.recover();await run('durable',0);assert.equal(requests.length,4);
  const prepare=owner.prepareInput;
  owner.prepareInput=async()=>{throw Error('local guard');};
  await assert.rejects(run('before',0));owner.prepareInput=prepare;
  const unsent=repo.list('tree_jobs',j=>j.notSent);assert.equal(unsent.length,1);
  assert.equal(requests.length,4);
  await run('before',0);assert.equal(requests.length,5);
  save('R6-native',{unknown,unsent,requests,jobs:repo.list('tree_jobs'),invocations:repo.list('tree_invocations')});
});

for(const window of [40000,260000])test('R1/R3 full native path '+window,async t=>{
  const replies=[];
  const f=await native(t,({input:i})=>{
    const reply=()=>{
      if (i.stage==='review')return review(i);
      if (!i.review && !i.readResults)return {reads:[history(i)]};
      if (!i.review && i.readResults.length===1)return {reads:i.readResults[0].value.map(source)};
      const exception=i.review?.flatMap(n=>n.findings).find(x=>x.judgment.includes('例外'))?.sourceRefs[0]
        ?? i.readResults?.find(r=>r.value.text?.includes('例外'))?.id;
      if(!exception)return {unread:['exception absent']};
      return {groups:[{previous:[],current:[{ref:'exception',kind:'understanding',nodeId:i.rootId,
        content:'离线不能自动执行',subject:'例外',reason:'末件限定',sourceKind:'assistant_inferred',
        sourceRefs:[exception],questions:[]}]}]};
    };
    const result=reply();replies.push(result);return result;
  });
  const {runtime,config,repo}=f;
  config.contextWindow=window;
  const s=runtime.episodes;
  const clock={now:0};s.now=()=>clock.now;
  const sources=new Map();
  runtime.resolveSource=s.resolveSource=r=>sources.get(digest(r));
  s.initialize();
  const {TreeService}=await import('../src/tree/tree.mjs');
  const tree=new TreeService({repository:repo,context:()=>({actor:{kind:'user',id:repo.userId}}),
    resolveSource:s.resolveSource});
  let root;
  for(let i=1;i<=12;i++) {
    const text='合成证据 '+i+' checking 条件 '.repeat(540)+(i===12?'例外，离线禁止自动执行。':'通常允许执行。');
    const ref={sessionId:'synthetic',seq:i,sha256:digest(text)};
    sources.set(digest(ref),{role:'user',origin:'user',text,id:'e'+i,sha256:ref.sha256});
    if(!root) root=tree.applyAttribution({requestId:'create',expected:{},input:{sessionId:'synthetic',nativeTurn:1,
      sourceRefs:[ref],userSourceRefs:[ref],actions:[{action:'create',name:'任务'}],statusChanges:[]}}).result.nodeIds[0];
    s.record({status:'settled',sessionId:'synthetic',id:'turn'+i,experienceRefs:[ref],startedAt:new Date(i).toISOString(),
      nodeIds:[root],ancestorPaths:[[repo.rootId(),root]]},true);
  }
  const scope=freezeScope(repo,{purpose:'extract',batchId:'base',cutoff:12,resolveSource:s.resolveSource,
    nodeIds:[root],writableNodeIds:[root],sources:[{id:'e1',version:1,ref:{sessionId:'synthetic',seq:1,
      sha256:[...sources.values()][0].sha256}}]});
  const result=commitGroup(repo,scope,{groupId:'seed',previous:[],current:[{ref:'base',kind:'understanding',nodeId:root,
    content:'可以自动执行',sourceKind:'assistant_inferred',sourceRefs:['e1'],reason:'要求',subject:'执行',questions:[]}]});
  assert.ok(result.ok,result.reason);
  clock.now=600000;await s.drain();
  const invocations=repo.list('tree_invocations');
  save('native-'+window,{...evidence({s,repo},f.requests),replies,invocations,jobs:repo.list('tree_jobs')});
  done(s);assert.equal(s.tasks.length,1);
  assert.equal(f.requests.some(x=>x.input.stage==='review'),window===40000);
  assert.equal(f.requests.some(x=>bytes(x.body)>96000),window===260000);
  assert.equal(invocations.length,f.requests.length);
  assert.ok(invocations.every(x=>x.episodeMeasurement.ok));
  assert.equal(repo.list('tree_cognition_receipts').length,2);
  const rows=repo.list('tree_item_versions',v=>v.content==='离线不能自动执行');
  assert.equal(rows.length,1);assert.equal(rows[0].sourceRefs[0].seq,12);
});

test('R2 a disclosed fact supports more than one judgment',async t=>{
  const f=seedWork(t,'time',0),{s}=f;
  const calls=trace(s,i=>{
    if (!i.mode)return match(i);
    if (!i.readResults)return {reads:[source({id:'own2'})]};
    const answer=final(i);
    answer.groups[0].previous[0].sourceRefs=['own2'];
    return answer;
  });
  await s.drain();save('R2-exclusive',evidence(f,calls));
  done(s);
  assert.equal(f.repo.list('tree_cognition_receipts').length,4);
});

test('R4 accumulated exceptions cannot fit synthesis, never publish partial findings',async t=>{
  const f=seedWork(t,'space',6),{s}=f;
  s.maxBytes=31000;
  const calls=trace(s,i=>{
    if (!i.readResults) return {reads:[history(i)]};
    if(i.stage==='review') return {findings:[{judgment:'例外'.repeat(1800),itemIds:[],sourceRefs:[]}]};
    return {reads:i.readResults[0].value.map(source)};
  });
  await s.drain();save('R4-synthesis',evidence(f,calls));
  assert.equal(s.tasks[0].error,'synthesis-capacity');
  assert.ok(s.tasks[0].checkpoint.blocked.capacity.excessBytes>0);
  assert.equal(s.tasks[0].checkpoint.continuation.delivered.filter(r=>r.kind==='source').length,6);
  assert.equal(f.repo.list('tree_cognition_receipts').length,2);
});

test('R5 frozen six, dynamic reads, later goals and names absent even after restart',async t=>{
  const f=seedWork(t,'time',3),{s,repo,root,seed,turn,jobs,create}=f;
  const late=create('FUTURE-NEW',root), future=seed(late,'FUTURE-A-B',7);
  const node=repo.get('tree_nodes',jobs);
  repo.transaction(()=>repo.save('tree_nodes',{...node,name:'FUTURE-RENAME'},node.revision));
  for(let i=7;i<=9;i++)s.record(turn('later'+i,'FUTURE-ORIGINAL-'+i),true);
  let stopped=false;
  const script=i=>{
    assert.doesNotMatch(JSON.stringify(i),new RegExp('FUTURE|later[789]|'+late+'|'+future.id));
    assert.equal(i.cutoff,6);
    if(!i.mode)return match(i);
    if(i.stage==='review'){
      if(!stopped){stopped=true;throw Error('stop before review submission');}
      return review(i);
    }
    if(i.review)return final(i);
    if(!i.readResults)return {reads:[history(i)]};
    return {reads:i.readResults[0].value.map(source)};
  };
  s.maxBytes=29000;
  const first=trace(s,script);
  await s.drain();
  const failed=s.tasks.find(x=>x.kind==='time');
  assert.ok(stopped);
  const after=f.s=new EpisodeScheduler({...f.config,maxBytes:29000});
  const continued=trace(after,script);
  after.initialize();after.retry(failed.id);await after.drain();done(after);
  assert.ok(continued.some(r=>r.input.stage==='synthesis'));
  assert.equal(continued[0].input.stage,'review');
  save('R5-restart',{...evidence(f,continued),first});
});

test('R5 an effective correction blocks the old match and all dependent candidates',async t=>{
  const f=seedWork(t,'time',3),{s,root,child,repo,turn}=f;
  const calls=trace(s,i=>{
    if(i.mode)throw Error('stop before response');
    return match(i);
  });
  await s.drain();
  const task=s.tasks.find(x=>x.kind==='time');
  const next=turn('seven','FUTURE-CORRECTED');
  s.record(next,true);
  const ref=next.experienceRefs[0];
  const old=repo.list('tree_item_versions',v=>v.itemId===f.first.id)[0];
  const scope=freezeScope(repo,{purpose:'time',batchId:'correction',rootId:root,nodeIds:[root,child],
    writableNodeIds:[root],cutoff:7,resolveSource:s.resolveSource,candidates:[f.first],
    sources:[{id:'seven',version:1,ref}]});
  const result=commitGroup(repo,scope,{groupId:'correct',previous:[{id:f.first.id,version:1,nodeId:root,
    action:'revise',refs:['correct'],reason:'纠正',parts:'更新',sourceRefs:['seven'],
    questionActions:old.questions.map(q=>({id:q.id,action:'keep',reason:'仍有效'}))}],
    current:[{ref:'correct',kind:'understanding',subject:'纠正',reason:'后来事实',nodeId:root,
      content:'FUTURE-CORRECTED',sourceKind:'assistant_inferred',sourceRefs:['seven'],questions:[]}]});
  assert.ok(result.ok,result.reason);
  const count=calls.length;
  s.retry(task.id);await s.drain();
  save('R5-correction',evidence(f,calls));
  assert.equal(calls.length,count);
  assert.equal(repo.get('tree_items',f.first.id).activeVersion,2);
  assert.equal(s.tasks.find(x=>x.kind==='time').error,'transfer_revoked');
});

test('R4 separate process continues after committed page',async t=>{
  const f=seedWork(t,'space',12),{s,repo}=f;
  const file=join(f.dir,'synthetic-originals.json');
  s.maxBytes=38000;
  let pages=0;
  const calls=trace(s,i=>{
    if(i.stage==='review'){
      if(++pages===2)throw Error('interrupt');
      return review(i);
    }
    return {reads:i.readResults?i.readResults[0].value.map(source):[history(i)]};
  });
  await s.drain();
  assert.equal(pages,2);
  const originals=new Map(f.originals);
  originals.set(digest(f.ref),s.resolveSource(f.ref));
  writeFileSync(file,JSON.stringify([...originals]));
  const {execFileSync}=await import('node:child_process');
  execFileSync(process.execPath,['test/fixtures/episode-resume.mjs',repo.filename,file]);
  const result=JSON.parse((await import('node:fs')).readFileSync(file+'.result'));
  assert.equal(result.calls[0].key,calls.at(-1).key);
  assert.equal(result.tasks[0].status,'done');
  assert.equal(result.calls.at(-1).input.stage,'synthesis');
  save('R4-process',{before:calls,...result});
});

test('R3 a local review may discover another original, then resume the pending list',async t=>{
  const f=seedWork(t,'space',12),{s}=f;
  s.maxBytes=38000;
  let added=false;
  const calls=trace(s,i=>{
    if (i.stage==='review') {
      if (!added) {added=true;return {reads:[source({id:'history-12'})]};}
      return review(i);
    }
    if (i.review)return {groups:[]};
    if (!i.readResults)return {reads:[history(i)]};
    return {reads:i.readResults[0].value.slice(0,-1).map(source)};
  });
  await s.drain();save('R3-discovery',evidence(f,calls));done(s);
  const read=new Set(calls.flatMap(c=>c.input.readResults?.filter(r=>r.kind==='source').map(r=>r.id)??[]));
  assert.equal(read.size,12);
  assert.ok(added);
  assert.match(JSON.stringify(calls.at(-1).input),/例外|反例/);
});

test('R1 explicit provider refusal stays distinct from a network interruption',async()=>{
  const {ChatGPTPlanAdapter}=await import('../src/desktop/chatgpt-plan-adapter.mjs');
  const calls=[];
  for(const rejected of [true,false]){
    const adapter=new ChatGPTPlanAdapter({
      session:{request:(_a,_m,send)=>send('synthetic',new AbortController().signal)},
      assertRequest:()=> 'learning',
      fetcher(url,{body}) {
        calls.push({rejected,body:JSON.parse(body)});
        if(!rejected)throw Error('unknown delivery');
        return Response.json({error:{code:'context_length_exceeded'}},{status:400});
      }});
    await assert.rejects(async()=>{
      for await(const chunk of adapter.stream(projected(config,{prompt:'研究工作条件',input:{mode:'time'}}))) assert.fail(chunk.type);
    },err=>{
      calls.at(-1).error=err.code;
      return (err.code==='CONTEXT_WINDOW_EXCEEDED')===rejected;
    });
  }
  assert.equal(calls.length,2);save('R1-rejection',calls);
});

test('A9 native correction after a successful sibling uses the normal read and receipt path',async t=>{
  const replies=[];
  let root;
  const proposed=(ref,source)=>({previous:[],current:[{ref,subject:'预览',content:ref,reason:'核实权限',
    kind:'understanding',nodeId:root,sourceKind:'assistant_inferred',sourceRefs:[source],questions:[]}]});
  const f=await native(t,({input})=>{
    const output=input.stage!=='reconsider'?
      {groups:[proposed('局部','a'),proposed('复核','unknown')]}:
      !input.readResults?{reads:[source({id:'a'})]}:{groups:[proposed('复核','a')]};
    replies.push(output);
    return output;
  });
  const {runtime,repo}=f,s=runtime.episodes,text='本地预览需要复核。';
  const ref={sessionId:'synthetic',seq:1,sha256:digest(text)};
  runtime.resolveSource=s.resolveSource=r=>digest(r)===digest(ref)?
    {role:'user',origin:'user',text,id:'a',sha256:ref.sha256}:null;
  const {TreeService}=await import('../src/tree/tree.mjs');
  const tree=new TreeService({repository:repo,context:()=>({actor:{kind:'user',id:repo.userId}}),
    resolveSource:s.resolveSource});
  root=tree.applyAttribution({requestId:'create',expected:{},input:{sessionId:'synthetic',nativeTurn:1,
    sourceRefs:[ref],userSourceRefs:[ref],actions:[{action:'create',name:'任务'}],statusChanges:[]}}).result.nodeIds[0];
  s.initialize();
  s.record({status:'settled',sessionId:'synthetic',id:'turn',experienceRefs:[ref],startedAt:new Date(1).toISOString(),
    nodeIds:[root],ancestorPaths:[[repo.rootId(),root]]});
  s.boundary('switch');await s.drain();
  save('A9',{...evidence({s,repo},f.requests),replies,jobs:repo.list('tree_jobs'),invocations:repo.list('tree_invocations')});
  done(s);
  assert.equal(f.requests.length,3);
  assert.equal(f.requests[2].input.readResults[0].value.text,text);
  assert.equal(repo.list('tree_cognition_receipts').length,2);
  assert.equal(repo.list('tree_invocations',x=>x.episodeMeasurement?.ok).length,3);
});
