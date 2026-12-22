import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, short } from './fixtures/tree-domain/helpers.mjs';
import { commitGroup, workView, learningView, changesSince, freezeScope, receipt, authorize } from '../src/tree/cognition.mjs';

function setup(t) {
  const f = fixture(t), { repo } = f;
  const root = f.create('产品'), child = f.create('预览',root), other = f.create('演示');
  const scope = { purpose:'time',batchId:'batch',rootId:root,cutoff:2,nodeIds:[root,child],writableNodeIds:[root,child],
    sources:[{id:'e',version:1,ref:f.ref}],resolveSource:f.items.resolveSource };
  const view = () => learningView(repo,scope);
  const freeze = () => freezeScope(repo,{...scope,candidates:view().map(({id,version})=>({id,version}))});
  const next = (ref, updates={}) => ({ref,nodeId:child,kind:'understanding',content:ref,subject:'预览',
    sourceKind:'assistant_inferred',sourceRefs:['e'],reason:'仅限预览',questions:[],...updates});
  const prev = (item,action,refs=[]) => ({id:item.id,version:item.version,nodeId:item.nodeId,action,refs,
    reason:'核对限制',parts:'预览',sourceRefs:['e'],questionActions:item.questions.map(({id})=>({id,action:action==='revise'||action==='keep'?'keep':'close',reason:'替代'}))});
  const submit = (groupId,current,previous=[],s=freeze()) => commitGroup(repo,s,{groupId,current,previous});
  return {...f,root,child,other,scope,view,freeze,next,prev,submit};
}
const q = { ref:'q',question:'可逆吗',choice:'是否可自动重建' };
test('S09 A/B version parity, question-only, A-only, both, neither, receipt conflicts',t=>{
  const {repo,view,next,prev,submit,child}=setup(t);
  const first=submit('a',[next('预览')]);
  assert.equal(first.ok,true,first.reason);
  assert.deepEqual(receipt(repo,'batch','a'),first);
  assert.deepEqual(submit('a',[next('预览')]),first);
  assert.equal(submit('a',[next('不同')]).reason,'REPLAY_CONFLICT');
  const update = (key, content, questions=[]) => submit(key,[next('x',{content,questions})],[prev(view()[0],'revise',['x'])]);
  assert.ok(update('b','预览',[q]).ok);
  const id=view()[0].questions[0].id;
  assert.ok(update('c','本地预览').ok);
  assert.equal(view()[0].questions[0].id,id);
  const cursor=changesSince(repo).cursor;
  assert.ok(submit('d',[],[prev(view()[0],'keep')]).ok);
  assert.equal(changesSince(repo,cursor).changes.length,0);
  const p=prev(view()[0],'revise',['x']);
  p.questionActions=[{id,action:'revise',ref:'q',reason:'限定条件'}];
  assert.ok(submit('e',[next('x',{content:'临时预览',questions:[{...q,question:'多快可回滚'}]})],[p]).ok);
  assert.equal(view()[0].version,4);
  const work=workView(repo,{nodeIds:[child]});
  assert.equal(work[0].version,4); assert.equal('questions' in work[0],false);
  assert.ok(submit('f',[],[prev(view()[0],'disable')]).ok);
  assert.deepEqual(view(),[]); assert.deepEqual(workView(repo,{nodeIds:[child]}),[]);
});
test('S09/S13 split fails during second write, retry and merge are atomic', t=>{
  const {repo,view,next,prev,submit}=setup(t);
  submit('a',[next('A',{questions:[q]})]);
  const p=prev(view()[0],'split',['X','Y']);
  const cursor=changesSince(repo).cursor;
  const split = () => submit('split',[next('X'),next('Y')],[p]);
  const save=repo.save;
  repo.save=function(k,r,...args){if(k==='tree_item_versions' && r.content==='Y') throw new Error('disk'); return save.call(this,k,r,...args);};
  assert.equal(split().ok,false); repo.save=save;
  assert.equal(changesSince(repo).cursor,cursor); assert.equal(view()[0].questions.length,1);
  assert.equal(receipt(repo,'batch','split'),null); assert.ok(split().ok);
  assert.equal(view().length,2); assert.ok(view().every(i=>!i.questions.length));
  const old=view().map(i=>prev(i,'merge',['Z']));
  assert.equal(submit('partial',[next('Z')],old.slice(1)).ok,false);
  assert.ok(submit('merged',[next('Z')],old).ok); assert.equal(view().length,1);
});
test('S08/S11 path movement, revoked evidence and local scopes',t=>{
  const {view,freeze,next,prev,submit,repo,root,child,other,scope}=setup(t);
  submit('a',[next('全篇不用某词'),next('删本节一段')]);
  const item=view().find(i=>i.content==='全篇不用某词');
  const frozen=freeze();
  assert.equal(authorize(repo,frozen,{op:'write',kind:'goal',id:other}).ok,false);
  const denied={...frozen,allow:r=>r.op!=='transfer'};
  assert.equal(submit('denied',[next('x',{nodeId:root})],[prev(item,'revise',['x'])],denied).reason,'FORBIDDEN');
  assert.ok(submit('move',[next('x',{content:item.content,nodeId:root})],[prev(item,'revise',['x'])]).ok);
  assert.equal(workView(repo,{nodeIds:[root]}).length,1);
  assert.equal(workView(repo,{nodeIds:[child]}).length,2);
  assert.ok(submit('withdraw',[],[prev(view().find(i=>i.nodeId===root),'disable')]).ok);
  assert.equal(view()[0].content,'删本节一段');
  scope.resolveSource=()=>null;
  assert.deepEqual(view(),[]); assert.equal(submit('late',[next('x')]).ok,false);
});
test('S12 explicit correction and withdrawal beat late proposals',t=>{
  const f=setup(t), {view,submit,next,prev,child,freeze}=f;
  submit('a',[next('old',{questions:[q]})]);
  const frozen=freeze(), old=view()[0];
  f.asModel('main',[child]); f.context.currentUserRefs=[f.ref];
  const revise = (action,version,extra={}) => f.items.reviseFromUserTurn(f.cmd({itemId:old.id,version,action,sourceRefs:[f.ref],...extra},f.expected('tree_items',old.id)));
  revise('rewrite',1,{replacement:'new'});
  assert.equal(submit('late',[],[prev(old,'disable')],frozen).reason,'VERSION_CONFLICT');
  assert.equal(view()[0].content,'new');
  assert.equal(submit('forbidden',[],[prev(view()[0],'disable')]).reason,'USER_PROTECTED');
  revise('withdraw',2); assert.deepEqual(view(),[]);
  assert.equal(submit('later',[],[prev(old,'disable')],frozen).ok,false);
});
test('S10 origin and cutoff survive method and structure changes',t=>{
  const {repo,view,scope,next,submit,child,other,freeze}=setup(t);
  submit('base',[next('理解')]);
  scope.purpose='space';
  const cursor=changesSince(repo).cursor;
  assert.ok(submit('method',[next('M',{kind:'method',content:{short,long:null,servesItemId:view()[0].id,extra:{kind:'steps',text:'先检查'}}})]).ok);
  assert.deepEqual(changesSince(repo,cursor).changes.map(c=>[c.origin,c.cutoff]),[['space',2]]);
  assert.equal(view().find(i=>i.kind==='method').content.short.action,short.action);
  const frozen=freeze(), node=repo.get('tree_nodes',child);
  const before=changesSince(repo).cursor;
  repo.transaction(()=>repo.save('tree_nodes',{...node,parentId:other},node.revision));
  assert.equal(changesSince(repo,before).changes.length,2);
  assert.equal(submit('stale',[next('x')],[],frozen).reason,'STALE_PATH');
});

import { stageUpgrade,stageRollback } from '../src/tree/cognition-migration.mjs';
import { TreeRepository } from '../src/tree/repository.mjs';
import { join } from 'node:path';
import { appendFileSync } from 'node:fs';
test('W6 staged migration, lazy old identity, restart, rollback and damaged backup',t=>{
  const f=setup(t), {repo,child,dir}=f;
  const node=repo.get('tree_nodes',child);
  repo.transaction(()=>repo.save('tree_nodes',{...node,modelQuestions:[{question:'独立旧问题'}]},node.revision));
  f.asModel('learning',[child]);
  f.propose(child,{understandings:[{content:'原文',sourceRefs:[f.ref],source:'user_expressed'}]});
  const user=repo.userId, stage=join(dir,'upgrade'), rollback=join(dir,'rollback');
  const before=repo.list('tree_items');
  assert.equal(before.length,1); repo.close();
  const report=stageUpgrade(repo.filename,stage,user);
  assert.equal(report.unbound,1);
  const open=(dir,name)=>new TreeRepository({treeFilename:join(dir,name+'.sqlite'),userId:user});
  const candidate=open(stage,'candidate');
  assert.deepEqual(learningView(candidate,f.scope)[0].questions,[]);
  const group={groupId:'g',previous:[],current:[f.next('新认识')]};
  const result=commitGroup(candidate,freezeScope(candidate,f.scope),group);
  assert.ok(result.ok); candidate.close();
  const reopened=open(stage,'candidate');
  assert.deepEqual(receipt(reopened,'batch','g'),result); reopened.close();
  stageRollback(stage,rollback,user);
  const restored=open(rollback,'restored'), archive=open(rollback,'retained-new');
  assert.deepEqual(restored.list('tree_items'),before);
  assert.equal(archive.list('tree_items').length,2);
  assert.equal(archive.get('tree_nodes',child).modelQuestions.length,1);
  restored.close(); archive.close();
  appendFileSync(join(stage,'before.sqlite'),'corrupt');
  assert.throws(()=>stageRollback(stage,join(dir,'damaged'),user),{code:'BACKUP_CHANGED'});
});

test('S08/S11/S12 duplicate evidence, protected memory, cross-goal disclosure and stale basis', t=>{
  const {scope,view,freeze,submit,next,prev,repo,child,root}=setup(t);
  const a=submit('A',[next('局部条件')]).items[0];
  const again=submit('again',[next('局部条件')]);
  assert.equal(again.items[0].id,a.id);
  const basis=[{id:a.id,version:a.version}];
  assert.ok(submit('inference',[next('全局推断',{nodeId:root,dependsOn:basis})]).ok);
  assert.equal(workView(repo,{nodeIds:[child]}).length,2);
  const frozen=freeze();
  scope.allow=req=>req.op!=='combine';
  assert.equal(submit('no',[next('禁止合读')]).ok,false);
  delete scope.allow;
  assert.ok(submit('disable',[],[prev(view().find(i=>i.id===a.id),'disable')],frozen).ok);
  assert.deepEqual(view(),[]);
  assert.equal(submit('revive',[next('局部条件')]).reason,'RETIRED_CLAIM');
});
test('S09 explicitly missing a subscription disposition cannot drop a question', t=>{
  const {submit,next,prev,view}=setup(t);
  assert.ok(submit('A',[next('原约定',{questions:[q]})]).ok);
  const p=prev(view()[0],'revise',['B']);
  p.questionActions=[];
  assert.equal(submit('B',[next('B')],[p]).reason,'MISSING_QUESTION');
  assert.equal(view()[0].questions.length,1);
  assert.equal(view()[0].version,1);
});
