import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './fixtures/tree-domain/helpers.mjs';
import { EpisodeScheduler } from '../src/tree/episode-scheduler.mjs';
import { freezeScope, commitGroup } from '../src/tree/cognition.mjs';
import { digest } from '../src/tree/contracts.mjs';

function setup(t) {
  const f = fixture(t), { repo } = f;
  const root=f.create('产品'), child=f.create('预览', root), jobs=f.create('后台',root), other=f.create('演示');
  const calls=[], clock={ ms:0 }, originals=new Map();
  const resolveSource = ref => originals.get(digest(ref)) ?? f.items.resolveSource(ref);
  const config = { repo,resolveSource,now:()=>clock.ms,invoke:async ({ input }) => {
    calls.push(input); return { groups:[],matches:[] };
  } };
  const s = new EpisodeScheduler(config);
  const turn = (id,text,extra={}) => {
    const ref=f.source(text);
    originals.set(digest(ref),{ ...resolveSource(ref),id });
    return { id,sessionId:'test',nodeIds:[child],startedAt:new Date(clock.ms).toISOString(),status:'settled',
      ancestorPaths:[repo.ancestors(child).map(n=>n.id)],experienceRefs:[ref],...extra };
  };
  const seed = (nodeId,ref,cutoff=0) => {
    const scope=freezeScope(repo,{purpose:'extract',nodeIds:[nodeId],writableNodeIds:[nodeId],sources:[{id:'old',version:1,ref:f.ref}],
      batchId:ref,cutoff,resolveSource});
    const result=commitGroup(repo,scope,{groupId:ref,previous:[],current:[{ref,nodeId,subject:ref,kind:'understanding',
      content:ref,sourceKind:'assistant_inferred',reason:'有依据',sourceRefs:['old'],questions:[{ref:'q',question:'可逆吗',choice:'能否自动'}]}]});
    assert.ok(result.ok,result.reason);
    return result.items[0];
  };
  return { ...f,config,root,child,jobs,other,s,calls,clock,turn,seed,originals };
}
function done(s) { assert.deepEqual(s.tasks.filter(t => t.status !== 'done').map(t => [t.kind,t.error,t.unread]),[]); }
for (const reason of ['complete','switch','compact']) test('S04/S05 boundaries '+reason, async t => {
  const { s,calls,turn,child }=setup(t);
  s.initialize();
  const a=turn('a','可以，但要回滚',{status:'failed'});
  s.record(a); s.record(a); s.record(turn('b','继续',{status:'interrupted'}));
  s.boundary('cascade',[child]); await s.drain(); assert.equal(calls.length,0);
  s.boundary(reason,[child]); s.boundary('compact',[child]); await s.drain(); done(s);
  assert.equal(calls.length,1); assert.deepEqual(calls[0].duties,['extract']);
  assert.deepEqual(calls[0].turns.map(x => x.end),['failed','interrupted']);
  s.boundary(reason,[child]); await s.drain(); assert.equal(calls.length,1);
});
test('S06/S07/S08 actual reads, background, directory-only, joint time and denied transfer',async t=>{
  const { s,root,jobs,child,other,turn,seed,calls }=setup(t);
  const a=seed(root,'干预'),b=seed(jobs,'接管'),c=seed(other,'演示');
  s.allow = q => !(q.op==='transfer' && q.id===c.id);
  s.initialize(); s.record(turn('E03','第一，手动。第二，自动。'),true);
  s.record(turn('E04','第二个，但仅本地')); s.record(turn('E05','继续'));
  s.invoke=async ({input})=>{
    calls.push(input);
    if (input.mode==='time') return {groups:input.items.map(i=>({current:[],previous:[{id:i.id,nodeId:i.nodeId,version:i.version,
      action:'keep',reason:'仍成立',refs:[],parts:'全部',sourceRefs:['E04'],questionActions:i.questions.map(q=>({id:q.id,action:'keep',reason:'仍待观察'}))}]}))};
    if (!input.readResults) return {reads:[b,c].map(({id,version})=>({kind:'candidate',id,version}))};
    return {groups:[],matches:[a,a,b,c].map(({id,version})=>({id,version,sourceIds:['E04'],fact:'选择自动',reason:'可逆'}))};
  };
  s.boundary('switch',[child]); await s.drain(); done(s);
  assert.equal(calls[0].background.turnId,'E03');
  assert.deepEqual(calls[0].items.map(i=>i.id),[a.id]);
  assert.deepEqual(calls[0].directory.map(i=>i.id),[b.id,c.id]);
  assert.equal(calls[1].readResults.length,2);
  assert.equal(calls.length,3); assert.equal(calls[2].mode,'time');
  assert.deepEqual(calls[2].items.map(i=>i.facts.length),[1,1]);
  assert.equal(s.tasks.find(t=>t.kind==='read').denied[0].id,c.id);
});
test('S10 global continuous idle, bootstrap and resumed activity',async t=>{
  const { s,root,jobs,other,calls,seed,clock }=setup(t);
  seed(root,'一'); seed(jobs,'二'); seed(other,'三'); s.initialize();
  s.activity('a',true); s.activity('b',true); s.activity('a',false);
  clock.ms=900000; await s.drain(); assert.equal(calls.length,0);
  s.activity('b',false); clock.ms+=599999; await s.drain(); assert.equal(calls.length,0);
  s.activity('b',true); s.activity('b',false); clock.ms+=600000;
  await s.drain(); await s.drain(); done(s); assert.deepEqual(calls.map(x=>x.rootId),[root]);
  seed(other,'四'); s.activity('b',true); s.activity('b',false); clock.ms+=600000;
  await s.drain(); done(s); assert.equal(calls.at(-1).rootId,other);
});
test('S13 independent failure, restart and subscription gap after cutoff',async t=>{
  const { s,root,child,seed,turn,config,calls }=setup(t);
  seed(root,'第一'); s.initialize();
  s.record(turn('a','试试')); s.invoke=async()=>({groups:[],matches:null});
  s.boundary('switch',[child]); await s.drain();
  const [task]=s.tasks; assert.equal(task.error,'invalid_matches'); assert.deepEqual(task.extractedParts,[1]);
  const next=new EpisodeScheduler(config); next.initialize(); next.retry(task.id); await next.drain(); done(next);
  assert.deepEqual(calls[0].duties,['match']);
  seed(root,'第二',0); await next.drain(); assert.equal(calls.length,1);
  next.boundary('switch',[child]); await next.drain(); done(next);
  assert.deepEqual(calls[1].duties,['match']); assert.deepEqual(calls[1].items.map(i=>i.content),['第二']);
});

test('episode-v1 native owner binds a single model request, reads committed result on replay',async t=>{
  const { nativeFixture } = await import('./fixtures/tree-model/native.mjs');
  const { TreeRuntime } = await import('../src/tree/runtime.mjs');
  const f=await nativeFixture(t,()=>({groups:[],matches:[]}));
  const config=f.enqueue("attribution").modelConfig;
  const runtime = new TreeRuntime({repository:f.repo,host:f.ctx,jobs:f.jobs,owner:f.owner,
    modelConfig:()=>config,defineTool:x=>x,createUserMessage:x=>x});
  const id=f.repo.rootId(),scope=freezeScope(f.repo,{purpose:'extract',batchId:'test',cutoff:1,nodeIds:[id],rootId:id,sources:[],candidates:[]});
  const packet={prompt:'只交付 groups。',input:{turns:[{turnId:'a'}]},scope,taskId:'t',key:'k'};
  assert.deepEqual(await runtime.invokeEpisode(packet),{groups:[],matches:[]});
  await runtime.invokeEpisode(packet);
  assert.equal(f.requests.length,1);
  assert.equal(f.requests[0].input.outputProtocol,'episode-v1');
  assert.equal(f.ledger.list()[0].status,'settled');
});

test('S13 late tool evidence links back without changing the original turn',async t=>{
  const {s,turn,child,calls,originals,source}=setup(t);
  s.initialize();
  const a=turn('E04','generate');
  const ref=a.experienceRefs[0];
  originals.set(digest(ref),{...originals.get(digest(ref)),origin:'tool-call',role:'assistant',content:[{id:'C1'}]});
  s.record(a); s.boundary('switch',[child]); await s.drain();
  const result=source('已经生成','tool','tool');
  const late={id:'E06',ref:result,toolCallId:'C1'};
  s.late('test',late); s.late('test',late);
  assert.equal(s.events.length,2); assert.equal(calls.length,1);
  assert.equal(s.events[0].refs.length,1); assert.equal(s.events[1].lateFor,'C1');
  s.boundary('compact',[child]); await s.drain(); done(s);
  assert.equal(calls[1].turns[0].lateFor,'C1');
});
test('S08 permission revoked before expansion does not yield a negative match',async t=>{
  const {s,root,child,jobs,seed,turn,calls}=setup(t);
  const a=seed(jobs,'另支');
  let revoked=false;
  s.allow=q=>!(revoked && q.id===a.id);
  s.invoke=async({input})=>{calls.push(input);revoked=true;return {reads:[{kind:'candidate',id:a.id,version:1}]};};
  s.initialize(); s.record(turn('E04','继续')); s.boundary('switch',[child]); await s.drain();
  assert.equal(calls.length,1);
  assert.equal(s.tasks[0].status,'failed'); assert.equal(s.tasks[0].matchedAll,undefined);
  assert.equal(calls[0].directory[0].rootId,root);
});
test('S10 return during read defers space; space writes never retrigger themselves',async t=>{
  const {s,child,turn,clock,calls,create}=setup(t);
  s.initialize(); create('更名来源',child);
  s.record(turn('E04','可以回滚'));
  s.invoke=async({input})=>{
    calls.push(input);
    if (!input.mode) {s.activity('editor',true); return {groups:[]};}
    return {groups:[{current:[{ref:'new',kind:'understanding',nodeId:child,subject:'限定',sourceKind:'assistant_inferred',
      sourceRefs:['E04'],reason:'仅限本地',content:'可回滚',questions:[]}],previous:[]}]};
  };
  clock.ms=600000; await s.drain(); assert.equal(calls.length,1);
  s.activity('editor',false); clock.ms+=600000;
  s.invoke=async({input})=>{
    calls.push(input);
    if (!input.readResults) return {reads:[{kind:'source',id:'E04',version:1}]};
    return {groups:[{previous:[],current:[{ref:'new',nodeId:child,subject:'条件',sourceKind:'assistant_inferred',kind:'understanding',
      sourceRefs:['E04'],reason:'仅限本地',content:'可回滚',questions:[]}]}]};
  };
  await s.drain(); done(s);
  assert.equal(calls.length,3); assert.deepEqual(s.state.pending,[]);
  s.activity('editor',true); s.activity('editor',false); clock.ms+=600000; await s.drain();
  assert.equal(calls.length,3);
});
test('S14 long single message resumes without publishing a partial commitment',async t=>{
  const {s,child,turn,calls,repo}=setup(t);
  s.initialize(); s.maxBytes=18000;
  const text='可以，'+'甲'.repeat(8500)+'但是不得发布。';
  s.record(turn('long',text));
  let interrupt=true;
  s.invoke=async({input})=>{
    if (input.part===2 && interrupt) {interrupt=false;throw new Error('read failure');}
    calls.push(input);
    assert.equal(repo.list('tree_items').length,0);
    return {groups:[{previous:[],current:[{ref:'new',nodeId:child,subject:'条件',sourceKind:'assistant_inferred',
      kind:'understanding',sourceRefs:['long'],reason:'仅限本地',content:input.part===input.parts?'禁止发布':'可以',questions:[]}]}]};
  };
  s.boundary('compact',[child]); await s.drain();
  assert.equal(s.tasks[0].status,'failed'); assert.equal(repo.list('tree_items').length,0);
  s.retry(s.tasks[0].id); await s.drain(); done(s);
  assert.ok(calls.length>=2); assert.equal(calls.map(i=>i.turns[0].sources[0].text).join(''),text);
  assert.equal(repo.list('tree_item_versions')[0].content,'禁止发布');
});
