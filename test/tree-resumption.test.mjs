import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
function evidence(name,data) {
  if(process.env.EPISODE_EVIDENCE)writeFileSync(join(process.env.EPISODE_EVIDENCE,'resume-'+name+'.json'),JSON.stringify(data,null,2));
}
import assert from 'node:assert/strict';
import { ChatGPTPlanAdapter,chatGPTPlanProvider } from '../src/desktop/chatgpt-plan-adapter.mjs';
import { TreeJobs } from '../src/tree/jobs.mjs';
import { TreeModelOwner } from '../src/tree/model-owner.mjs';
import { TreeRuntime } from '../src/tree/runtime.mjs';
import { NativeModelRecords } from '../src/tree/native-model-records.mjs';
import { modelView } from '../src/tree/model-view.mjs';
import { canonicalJson,digest } from '../src/tree/contracts.mjs';
import { EpisodeScheduler } from '../src/tree/episode-scheduler.mjs';
import { setup,done } from './fixtures/episode.mjs';

const provider=chatGPTPlanProvider('synthetic'), model='gpt-6.3-astra';
const config={provider,model,reasoningEffort:null,maxTokens:null,preset:'test',cwd:'/tmp',
  modelVersion:'test',priceVersion:'test',budgetScope:'dsh-native',stage:'desktop'};
function response(change=()=>{}) {
  const r={id:'resp_synthetic',model,output:[]};
  const error={code:'server_is_overloaded',headers:{'retry-after':'349','retry-after-ms':'349000'}};
  const events=[{type:'response.created',response:r},{type:'response.in_progress',response:r},
    {type:'response.metadata',response_id:r.id},{type:'error',error},
    {type:'response.failed',response:{...r,status:'failed',error}}];
  change(events);
  return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),
      {headers:{'content-type':'text/event-stream','x-request-id':'req_synthetic123'}});
}
async function simulate(change,role='learning') {
  const adapter=new ChatGPTPlanAdapter({session:{request:(_a,_m,send)=>send('synthetic',new AbortController().signal)},
    assertRequest:()=>role,fetcher:async()=>response(change)});
  try {
    for await (const chunk of adapter.stream({provider,model,messages:[{role:'user',content:[{type:'text',text:'Synthetic'}]}],tools:[]})) void chunk;
  } catch(e) { return e.failure ?? {code:e.code}; }
  assert.fail('unexpected success');
}
test('overload requires matching terminal evidence and no partial output',async()=>{
  for (const transform of [()=>{},e=>delete e[3].error.headers['retry-after'],e=>delete e[3].error.headers['retry-after-ms'],
    e=>e.splice(3,1), e=>e[3]={type:'error',...e[3].error}]) {
    const f=await simulate(transform);
    assert.equal(f.code,'CHATGPT_LEARNING_OVERLOADED',JSON.stringify(f));
    assert.equal(f.providerRetryAfterMs,349000);
  }
  for (const transform of [e=>e.pop(),e=>e[4].response.id='resp_wrong',e=>e[4].response.output.push({type:'function_call'}),
    e=>e.push({type:'response.completed'}),e=>e.splice(3,0,{type:'response.output_text.delta',output_index:0,content_index:0,delta:'partial'}),
    e=>e[4].response.error={code:'other'},e=>e[3].error.headers['retry-after']='bad']) {
    assert.notEqual((await simulate(transform)).code,'CHATGPT_LEARNING_OVERLOADED');
  }
  assert.notEqual((await simulate(undefined,'main')).code,'CHATGPT_LEARNING_OVERLOADED');
});

function harness(t) {
  const f=setup(t),{repo,clock}=f;
  const jobs=new TreeJobs({repository:repo,assertSources:()=>true,now:()=>clock.ms});
  jobs.assertEpisode=()=>true;
  const rt=Object.assign(Object.create(TreeRuntime.prototype),{repo,jobs,shutdown:new AbortController(),
    backgroundModelConfig:()=>config,verifyEpisode:()=>true,episodes:f.s});
  const records=new NativeModelRecords(repo,{assertRequest:opts=>({requestId:opts.id})});
  const owner=new TreeModelOwner({jobs,ledgerLookup:id=>records.get(id)});
  async function overload(id,modify=()=>{}) {
    const job=jobs.prepare(id);
    const message={role:'user',id:'m',source:{kind:'arcfold/tree-job',jobId:id,inputHash:job.inputHash},
      content:[{type:'text',text:canonicalJson(modelView(job.input))}]};
    jobs.bindMessage(id,message);jobs.submit(id);
    const call=jobs.admitInvocation(id,{turn:1,step:1,stepStartSeq:1,requestHash:digest(message),allowedTools:[]});
    const failure=await simulate();
    for await(const chunk of records.stream({id:call.ledgerRequestId,provider,model},async function*(){
      yield {type:'finish',reason:{kind:'error',failure}};
    })) void chunk;
    const events=[{seq:1,type:'turn/start',data:{turn:1}},{seq:2,type:'user/message',data:message},
      {seq:4,type:'turn/end',data:{turn:1,reason:{kind:'error',error:{...failure}}}}];
    modify(events);
    return owner.consume(id,events);
  }
  rt.owner={run:id=>overload(id)};
  const invoke=packet=>rt.invokeEpisode({...packet,taskId:packet.scope.batchId});
  return {...f,rt,overload,invoke};
}

test('native record, job and session must agree before creating a successor',async t=>{
  const {root,rt,overload,clock,repo}=harness(t);
  const packet={prompt:'synthetic',scope:{nodeIds:[root],rootId:root,sources:[],candidates:[]},
    input:{mode:'time'},taskId:'synthetic',key:'original'};
  await assert.rejects(rt.invokeEpisode(packet),{code:'OVERLOAD_WAIT'});
  const first=repo.list('tree_jobs')[0];
  assert.equal(first.recovery.retryAt,349000);
  clock.ms=348999;
  await assert.rejects(rt.invokeEpisode(packet),{code:'OVERLOAD_WAIT'});
  clock.ms++;
  rt.verifyEpisode=()=>false;
  await assert.rejects(rt.invokeEpisode(packet),{code:'JOB_STALE'});
  assert.equal(repo.list('tree_jobs').length,1);
  rt.verifyEpisode=()=>true;
  await assert.rejects(rt.invokeEpisode(packet),{code:'OVERLOAD_WAIT'});
  const second=repo.list('tree_jobs').find(j=>j.trigger.retriesOverload===first.id);
  assert.equal(second.recovery.attempt,2);
  assert.equal(second.recovery.retryAt-clock.ms,698000);
  evidence('repeat',repo.list('tree_jobs'));
  for(const [i,change] of [e=>e[2].data.reason.error.providerRetryAfterMs++,e=>e.splice(2,0,{type:'tool/result',seq:3}),
    e=>e.splice(2,0,{type:'assistant/message',seq:3}),e=>e.pop()].entries()){
    const {rt,overload,root}=harness(t);
    rt.owner.run=id=>overload(id,change);
    await assert.rejects(rt.invokeEpisode({...packet,scope:{...packet.scope,nodeIds:[root],rootId:root},key:'unknown'+i,taskId:'other'+i}),{code:'RESULT_UNKNOWN'});
  }
});

test('time resumes only the fifth-material request after restart, then releases space',async t=>{
  const {s,rt,clock,root,other,jobs,seed,turn,config,invoke,repo}=harness(t);
  const a=seed(root,'开关');
  seed(jobs,'授权');seed(other,'导出');seed(other,'分享');
  s.initialize();
  for(let i=1;i<=6;i++) s.record(turn('E'+i,'合成记录'+i),i!==6);
  const calls=[];
  const ref=n=>({kind:'source',id:'E'+n,version:1});
  let original;
  s.invoke=async packet=>{
    const {input}=packet;
    calls.push([input.mode,input.rootId,input.readResults?.length]);
    if(input.mode==='space') return {groups:[]};
    if(input.mode!=='time')return {groups:[],matches:[{id:a.id,version:a.version,sourceIds:['E6'],fact:'开启',reason:'合成'}]};
    if(!input.readResults)return {reads:[ref(1)]};
    if(input.readResults.length===1)return {reads:[2,3,4,5].map(ref)};
    if(!original){ original=packet;return invoke(packet); }
    assert.deepEqual(input,original.input);
    rt.owner.run=async id=>{
      assert.ok(rt.jobs.get(id).trigger.retriesOverload);
      return {status:'committed',validatedResult:{groups:input.items.map(i=>({current:[],previous:[
        {id:i.id,nodeId:i.nodeId,version:i.version,action:'keep',reason:'仍成立',refs:[],parts:'全部',sourceRefs:['E6'],
          questionActions:i.questions.map(q=>({id:q.id,action:'keep',reason:'仍待观察'}))}]}))}};
    };
    return invoke(packet);
  };
  clock.ms=600000;
  await s.drain();
  const summary=()=>JSON.stringify([calls,s.tasks.map(t=>[t.kind,t.status,t.error])]);
  assert.equal(s.tasks.find(t=>t.kind==='time')?.status,'waiting',summary());
  assert.equal(s.nextWake(),949000);
  const held=[];
  function checkRelease(scheduler) {
    const tasks=scheduler.tasks;
    if(!held.length && scheduler.state.researchState==='complete' && scheduler.state.done===scheduler.state.epoch &&
        ['time','space'].every(kind=>tasks.some(t=>t.kind===kind && t.rootId===root && t.status==='done')) &&
        tasks.every(t=>t.status==='done' && !t.submission && !t.unread?.length) &&
        repo.list('tree_cognition_receipts').length===5) held.push('合成末问');
  }
  checkRelease(s);assert.deepEqual(held,[]);
  evidence('waiting',{state:s.state,tasks:s.tasks,calls,held});
  assert.deepEqual(calls.filter(c=>c[0]==='space').map(c=>c[1]),[other]);
  assert.notEqual(s.state.done,s.state.epoch);
  const next=new EpisodeScheduler({...config,invoke:s.invoke});
  next.initialize();clock.ms+=348999;
  await next.drain();
  assert.equal(calls.length,5,summary());checkRelease(next);assert.deepEqual(held,[]);
  clock.ms++;
  await Promise.all([next.drain(),next.drain()]);await next.drain();
  assert.equal(next.state.researchState,'complete',summary());
  done(next);
  assert.deepEqual(calls.filter(c=>c[0]==='time').map(c=>c[2]),[undefined,1,5,5]);
  assert.deepEqual(calls.filter(c=>c[0]==='space').map(c=>c[1]),[other,root]);
  assert.equal(repo.list('tree_jobs').length,2);
  checkRelease(next);checkRelease(next);assert.deepEqual(held,['合成末问']);
  evidence('resumed',{state:next.state,tasks:next.tasks,calls,held,receipts:repo.list('tree_cognition_receipts')});
});

test('real native learning session persists overload and resumes with a separate receipt',async t=>{
  const {nativeFixture}=await import('./fixtures/tree-model/native.mjs');
  const f=await nativeFixture(t,()=>assert.fail('unexpected transport'),{nativeModels:true});
  const {ctx,jobs,owner,repo}=f;
  const calls=[];
  const adapter=new ChatGPTPlanAdapter({session:{request:(_a,_m,send)=>send('synthetic',new AbortController().signal)},
    assertRequest:()=> 'learning',fetcher:async(_url,init)=>{
      calls.push(JSON.parse(init.body));
      if(calls.length===1)return response();
      const r={id:'resp_recovered',model};
      const events=[{type:'response.created',response:r},{type:'response.completed',response:{...r,status:'completed',
        output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'{"groups":[]}'}]}],
        usage:{input_tokens:20,output_tokens:5,total_tokens:25,input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}}}}];
      return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}});
    }});
  ctx.llm.registerAdapter([provider],adapter);
  let ms=0;jobs.now=()=>ms;
  jobs.assertEpisode=()=>true;
  const rt=Object.assign(Object.create(TreeRuntime.prototype),{repo,jobs,owner,shutdown:new AbortController(),
    backgroundModelConfig:()=>({...config,reasoningEffort:'medium',maxTokens:2048,cwd:f.root,preset:'tree-fixture',contextWindow:272000}),verifyEpisode:()=>true});
  const root=repo.rootId();
  const packet={prompt:'合成空间研究',scope:{purpose:'space',nodeIds:[root],rootId:root,sources:[],candidates:[]},
    input:{mode:'space',stage:'whole'},taskId:'synthetic',key:'original'};
  try {
    await assert.rejects(rt.invokeEpisode(packet),{code:'OVERLOAD_WAIT'});
    assert.equal(calls.length,1);
    ms=349000;
    await rt.invokeEpisode(packet);
    await rt.invokeEpisode(packet);
    assert.equal(calls.length,2);
    assert.deepEqual(repo.list('tree_jobs').map(j=>j.status).sort(),['committed','failed']);
    assert.equal(repo.list('tree_invocations').length,2);
    assert.equal(f.nativeRecords.summary().records.find(r=>r.overload).usage,null);
    evidence('native',{calls,jobs:repo.list('tree_jobs'),invocations:repo.list('tree_invocations')});
    const lookup=owner.ledgerLookup;
    owner.ledgerLookup=()=>null;
    const late={...packet,key:'late',taskId:'late'};
    await assert.rejects(rt.invokeEpisode(late),{code:'RESULT_UNKNOWN'});
    const uncertain=repo.list('tree_jobs',j=>j.status==='unknown')[0];
    assert.ok(uncertain);
    await assert.rejects(rt.invokeEpisode(late),{code:'RESULT_UNKNOWN'});
    const s=new EpisodeScheduler({repo});
    s.ensure();
    s.save('tree_episode_tasks',{id:'late'},{kind:'time',rootId:root,cutoff:0,status:'failed',
      error:'RESULT_UNKNOWN',uncertain:uncertain.id});
    s.reconcileRecovered([]);assert.equal(s.tasks[0].status,'failed');
    owner.ledgerLookup=lookup;
    s.reconcileRecovered(await owner.recover());
    assert.equal(s.tasks[0].status,'ready');
    await rt.invokeEpisode(late);
    assert.equal(calls.length,3);
    evidence('late',{jobs:repo.list('tree_jobs'),invocations:repo.list('tree_invocations')});
  } catch(e) {
    t.diagnostic(JSON.stringify(repo.list('tree_jobs').map(j=>[j.status,j.error])));
    t.diagnostic(JSON.stringify(f.nativeRecords.summary()));
    throw e;
  }
});

for (const revoke of [false,true]) test('space overload during split review, additional reads and permission recheck, revoked='+revoke,async t=>{
  const {s,root,child,repo,turn,seed,config,clock,rt,invoke}=harness(t);
  seed(root,'第一项');seed(child,'第二项');s.initialize();
  for(let i=1;i<=12;i++)s.record(turn('h'+i,'合成例子'+i+' 条件 evidence '.repeat(525),
    {nodeIds:[root],ancestorPaths:[[repo.rootId(),root]]}),true);
  const source=id=>({kind:'source',id,version:1});
  const count=new Map();
  let failed,extra=false,reviews=0;
  s.maxBytes=38000;
  s.invoke=async packet=>{
    const {input,key}=packet;
    count.set(key,(count.get(key)??0)+1);
    assert.ok(Buffer.byteLength(JSON.stringify({input,prompt:packet.prompt}))<=s.maxBytes);
    if(input.stage==='review'){
      const output={findings:input.readResults.map(r=>({judgment:'合成阅读',itemIds:[],sourceRefs:[r.id]}))};
      if(++reviews===2){failed=key;return invoke(packet);}
      if(key===failed){
        rt.owner.run=async()=>({status:'committed',validatedResult:output});
        return invoke(packet);
      }
      return output;
    }
    if(!input.review)return {reads:Array.from({length:12},(_,i)=>source('h'+(i+1)))};
    if(!extra){extra=true;return {reads:[source('h1')]};}
    assert.equal(input.readResults[0].id,'h1');
    return {groups:[]};
  };
  clock.ms=600000;await s.drain();
  assert.equal(s.tasks[0].status,'waiting',s.tasks[0].error);
  const next=new EpisodeScheduler({...config,invoke:s.invoke,maxBytes:s.maxBytes});
  next.initialize();next.activity('foreground',true);
  clock.ms+=349000;await next.drain();
  assert.equal(count.get(failed),1);assert.equal(next.nextWake(),Infinity);
  next.activity('foreground',false);
  assert.equal(next.nextWake(),clock.ms+600000);
  if(revoke)rt.verifyEpisode=()=>false;
  clock.ms+=600000;await next.drain();
  evidence("split-"+revoke,{tasks:next.tasks,count:[...count],extra,reviews});
  if(revoke){
    assert.equal(next.tasks[0].error,'JOB_STALE');
    assert.equal(repo.list('tree_jobs').length,1);
    assert.equal(next.state.researchState,'blocked');
  } else {
    done(next);assert.ok(extra);assert.ok(reviews>3);
    for(const [key,n] of count)assert.equal(n,key===failed?2:1);
  }
});

test('deadline wakes idle scheduler without user input, repeated scheduling owns one timer',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  let wakeups=0;
  const rt=Object.assign(Object.create(TreeRuntime.prototype),{episodes:{state:{idleSince:0,epoch:1,scanned:1,done:null},
    nextWake:()=>949000,now:()=>600000},kick:()=>wakeups++});
  rt.scheduleIdle();rt.scheduleIdle();
  t.mock.timers.tick(348999);assert.equal(wakeups,0);
  t.mock.timers.tick(1);assert.equal(wakeups,1);
});
