import {createChatGPTPlanSession} from '../src/desktop/chatgpt-plan-session.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
const id='gpt-6.3-astra';
function setup(){
 const a={accessToken:'fixture',sessionId:'first',expiresAt:Date.now()+3600000,scopes:['resource.invoke','chatgpt.tokens.use.direct']};
 const state={active:'a',accounts:{a}},f={a,state,reads:0,sends:0,status:200,list:[]};
 const session=createChatGPTPlanSession({vault:{transaction:fn=>fn(state,async()=>{})},fetcher:async()=>{
  f.reads++;f.abort?.();return Response.json({models:f.list.map(slug=>({slug,display_name:'test',visibility:'list'}))},{status:f.status})
 }});
 return Object.assign(f,{session,read:()=>session.models('a'),run:signal=>session.request('a',id,(_,__,sid)=>{f.sends++;return sid},signal)});
}
test('missing cached model returns',async()=>{const f=setup();await f.read();f.list=[id];assert.equal(await f.run(),'first');assert.equal(f.reads,2);assert.equal(f.sends,1)});
test('login renewed',async()=>{const f=setup();f.list=[id];await f.read();f.a.sessionId='second';assert.equal(await f.run(),'second');assert.equal(f.reads,2);assert.equal(f.sends,1)});
test('confirmed missing',async()=>{const f=setup();await f.read();await assert.rejects(f.run(),{code:'chatgpt_model_unavailable'});assert.equal(f.reads,2);assert.equal(f.sends,0)});
for(const status of [403,503])test(String(status),async()=>{const f=setup();await f.read();f.status=status;await assert.rejects(f.run(),{code:status===503?'chatgpt_models_unavailable':'chatgpt_plan_permission_required'});assert.equal(f.sends,0)});
test('cancel',async()=>{const f=setup();f.list=[id];const c=new AbortController();f.abort=()=>c.abort();await assert.rejects(f.run(c.signal));assert.equal(f.sends,0)});
test('account switch',async()=>{const f=setup();f.list=[id];await f.read();f.state.active='other';await assert.rejects(f.run(),{code:'chatgpt_account_changed'});assert.equal(f.sends,0)});
test('parallel valid calls',async()=>{const f=setup();f.list=[id];await f.read();await Promise.all([f.run(),f.run()]);assert.equal(f.reads,1);assert.equal(f.sends,2)});
