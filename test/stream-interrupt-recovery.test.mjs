import {test} from 'node:test';
import assert from 'node:assert/strict';
import {planContinuation} from '../src/desktop/chatgpt-plan-continuation.mjs';
import {ChatGPTPlanAdapter} from '../src/desktop/chatgpt-plan-adapter.mjs';
const model='gpt-6.3-astra', provider='chatgpt-plan-test';
function fixture(t,mode){
 let opens=0,writes=0,full=0;
 const body={id:'test',model,status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'ok'}]}],usage:{input_tokens:1,output_tokens:2,total_tokens:3,input_tokens_details:{cached_tokens:0}}};
 const start={type:'response.created',response:{id:'test',model}};
 const chain=planContinuation('http://127.0.0.1:1',(_,init)=>{
   full++;assert(JSON.parse(init.body).input.length);
   return new Response([start,{type:'response.completed',response:body}].map(x=>'data: '+JSON.stringify(x)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}})
 },()=>{
  opens++;
  const s={readyState:1,close(){this.readyState=3},send(){
    writes++;queueMicrotask(()=>{
      if(mode==='partial')this.onmessage({data:JSON.stringify(start)});
      if(mode==='abort')ctl.abort();
      else this.onclose({type:'close',reason:'do not log'});
    });
  }};
  queueMicrotask(()=>{s.onopen();if(mode==='closing')s.readyState=2});
  return s;
 });
 t.after(()=>chain.close());
 let ctl;
 const adapter=new ChatGPTPlanAdapter({session:{request:(_a,_m,send,signal)=>send('local',signal,'registration',false)},assertRequest:()=> 'main',fetcher:chain.send});
 async function run(sessionId='one'){
  ctl=new AbortController();const result=[];
  for await(const c of adapter.stream({model,provider,sessionId,signal:ctl.signal,messages:[{role:'user',content:[{type:'text',text:'a'.repeat(20000)}]}]}))result.push(c.type);
  assert.equal(result.at(-1),'finish')
 }
 return {run,stats:()=>[opens,writes,full]};
}
for (const mode of ['empty','partial'])test(mode+' after send: no replay, next uses HTTPS, scoped, expires',async t=>{
 let time=0;t.mock.method(performance,'now',()=>time);
 const f=fixture(t,mode);
 await assert.rejects(f.run(),e=>e.code==='CHATGPT_STREAM_INTERRUPTED'&&!e.message.includes('do not log')&&e.message.includes(mode==='empty'?'尚未收到数据':'已收到数据'));
 assert.deepEqual(f.stats(),[1,1,0]);await f.run();assert.deepEqual(f.stats(),[1,1,1]);
 await assert.rejects(f.run('two'));assert.deepEqual(f.stats(),[2,2,1]);
 time=600001;await assert.rejects(f.run());assert.deepEqual(f.stats(),[3,3,1]);
});
test('closing before send uses fallback exactly once',async t=>{const f=fixture(t,'closing');await f.run();assert.deepEqual(f.stats(),[1,0,1])});
test('cancel does not replay or penalize next message',async t=>{const f=fixture(t,'abort');await assert.rejects(f.run());await assert.rejects(f.run());assert.deepEqual(f.stats(),[2,2,0])});
for (const [kind,hint] of [['incomplete','服务端返回未完成'],['early','未收到完整结束标记'],['read','读取回复失败']])
test('unfinished tool withheld: '+kind,async()=>{
 const events=[{type:'response.created',response:{id:'x',model}},{type:'response.output_item.done',item:{type:'function_call',call_id:'x',name:'read',arguments:'{}'}}];
 if(kind==='incomplete')events.push({type:'response.incomplete'});
 const response=new Response(new ReadableStream({
  start(c){for(const item of events)c.enqueue(new TextEncoder().encode('data: '+JSON.stringify(item)+'\n\n'))},
  pull(c){if(kind==='read')c.error(new Error('private'));else c.close()}
 }),{headers:{'content-type':'text/event-stream'}});
 const adapter=new ChatGPTPlanAdapter({session:{request:(_a,_m,send,signal)=>send('local',signal,'registration',false)},assertRequest:()=> 'main',fetcher:async()=>response});
 const seen=[];
 await assert.rejects(async()=>{
   for await(const chunk of adapter.stream({model,provider,sessionId:'one',signal:new AbortController().signal,messages:[{role:'user',content:[{type:'text',text:'local'}]}]}))seen.push(chunk.type)
 },e=>e.code==='CHATGPT_STREAM_INTERRUPTED'&&e.message.includes(hint)&&!e.message.includes('private'));
 assert.deepEqual(seen,[]);
});
