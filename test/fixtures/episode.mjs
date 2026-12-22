import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './tree-domain/helpers.mjs';
import { EpisodeScheduler } from '../../src/tree/episode-scheduler.mjs';
import { freezeScope, commitGroup } from '../../src/tree/cognition.mjs';
import { digest } from '../../src/tree/contracts.mjs';

export function setup(t) {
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
export function done(s) { assert.deepEqual(s.tasks.filter(t => t.status !== 'done').map(t => [t.kind,t.error,t.unread]),[]); }
