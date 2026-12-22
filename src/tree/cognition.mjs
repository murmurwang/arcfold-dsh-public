import { eligible } from './episode-horizon.mjs';
import { liveBasis } from './modeling.mjs';
import { randomUUID } from 'node:crypto';
import { digest, fail, oneOf, shape, sourceRefs, text, validateShort, validateLong, validateMethodLink } from './contracts.mjs';
import { cognitionPrompt } from './cognition-prompt.mjs';
export { cognitionPrompt };

const requireThat = (condition, code) => { if (!condition) fail(code, code); };
const same = (a, b) => digest(a) === digest(b);
const distinct = values => new Set(values).size === values.length;
const versionKey = (id, v) => digest(['item_version', id, v]);
const receiptKey = (batch, group) => digest(['cognition', batch, group]);
const active = row => row && row.lifecycle === 'active' && !row.stale && row.validation !== 'refuted' && row.kind !== 'supplement';
const pathKey = (repo, id) => digest(repo.ancestors(id).map(n => [n.id, n.parentId, n.name]));
const permits = (scope, request) => !scope.allow || scope.allow({purpose:scope.purpose,rootId:scope.rootId,...request}) === true;
const read = (kind, id, version) => ({ op: 'read', kind, id, version });

export function freezeScope(repo, scope) {
  const nodeIds = [...new Set(scope.nodeIds)];
  const paths = Object.fromEntries(nodeIds.map(id => [id, pathKey(repo, id)]));
  return { ...scope, nodeIds, paths, sources: structuredClone(scope.sources ?? []),
    candidates: structuredClone(scope.candidates ?? []), writableNodeIds: [...(scope.writableNodeIds ?? [])] };
}

function goal(repo, scope, id, write = false) {
  requireThat(scope.nodeIds.includes(id) && permits(scope, read('goal', id)), 'OUT_OF_SCOPE');
  const path = repo.ancestors(id);
  if (scope.paths) requireThat(scope.paths[id] === pathKey(repo, id), 'STALE_PATH');
  if (write) requireThat(scope.writableNodeIds?.includes(id) && permits(scope, { op: 'write', kind: 'goal', id }), 'READ_ONLY');
  if (scope.rootId && ['time', 'space'].includes(scope.purpose))
    requireThat((path[1]?.id ?? path[0].id) === scope.rootId, 'OUT_OF_ROOT');
}

function verified(refs, resolve, user = false) {
  let human = false;
  requireThat(refs?.length && typeof resolve === 'function', 'SOURCE_REQUIRED');
  for (const ref of refs) {
    sourceRefs([ref], r => {
      const value = resolve(r);
      if (value?.revoked || value?.deleted) return null;
      human ||= value?.role === 'user' && value.origin === 'user';
      return value;
    });
  }
  requireThat(!user || human, 'USER_SOURCE_REQUIRED');
  return refs;
}

// Old node-level questions have no immutable owner. Only an inline question
// with a real version and distinguishing condition can be joined without guessing.
function boundQuestions(record) {
  if (record.questions) return record.questions;
  const model = record.model;
  if (!model?.question?.trim() || !model.distinguish?.trim()) return [];
  return [{id:digest(['bound',record.itemId,record.version]), question:model.question,
    choice:model.distinguish, legacy:true}];
}

function itemView(repo, scope, row, learning) {
  requireThat(active(row) && eligible(repo,scope,row), 'INACTIVE_ITEM');
  goal(repo, scope, row.nodeId);
  const { id, kind, nodeId, activeVersion: version, userProtected } = row;
  requireThat(permits(scope, read('candidate', id, version)), 'FORBIDDEN');
  const record = repo.get('tree_item_versions', versionKey(id, version));
  requireThat(record, 'MISSING_VERSION');
  requireThat(liveBasis(repo,record.model) && liveBasis(repo,record.cognitionBasis), 'STALE_BASIS');
  if (scope.resolveSource) verified(record.sourceRefs, scope.resolveSource);
  if (learning && record.sourceRefs.some(ref => scope.allow && !permits(scope, {
    op:'use', kind:'candidate', id, version, sourceRef:ref
  }))) fail('FORBIDDEN','Underlying evidence is no longer usable');
  if (kind === 'method') {
    const bundle = repo.get('tree_methods',digest(['method',id,version]));
    requireThat(bundle && !bundle.pendingScriptRequests?.length, 'INACTIVE_ITEM');
  }
  const view = { id, kind, nodeId, version, userProtected, content: record.content,
    sourceKind: record.sourceKind, sourceRefs: record.sourceRefs };
  if (record.subject || record.model?.subject) view.subject = record.subject ?? record.model.subject;
  if (learning) view.questions = boundQuestions(record);
  return view;
}

function views(repo, scope, learning) {
  const ids = learning ? scope.nodeIds : [...new Set(scope.nodeIds.flatMap(id => {
    const node = repo.get('tree_nodes', id);
    return node && !node.deleted ? repo.ancestors(id).map(n => n.id) : [];
  }))];
  const result = [];
  for (const row of repo.listByNodeIds('tree_items', ids, active)) {
    try { result.push(itemView(repo, { ...scope, nodeIds: ids }, row, learning)); }
    catch (error) {
      if (!['STALE_BASIS','INACTIVE_ITEM','SOURCE_CHANGED','SOURCE_REQUIRED','FORBIDDEN','OUT_OF_SCOPE','OUT_OF_ROOT','NODE_NOT_FOUND','TREE_CYCLE'].includes(error.code)) throw error;
    }
  }
  return result;
}
export const workView = (repo, scope) => views(repo, scope, false);
export const learningView = (repo, scope) => views(repo, scope, true);

function check(repo, scope, request) {
  const { op, kind, id, version, withRefs = [] } = request;
  oneOf(op, ['read','write','combine','transfer'], 'permission');
  oneOf(kind, ['goal','source','candidate'], 'resource');
  requireThat(permits(scope, request), 'FORBIDDEN');
  if (kind === 'source') {
    const source = scope.sources.find(s => s.id === id && s.version === version);
    requireThat(source && op !== 'write' && permits(scope, read(kind, id, version)), 'SOURCE_DENIED');
    verified([source.ref], scope.resolveSource);
  } else if (kind === 'candidate') {
    requireThat(scope.candidates.some(c => c.id === id && c.version === version), 'NOT_OFFERED');
    const row = repo.get('tree_items', id);
    requireThat(active(row) && row.activeVersion === version, 'VERSION_CONFLICT');
    itemView(repo, scope, row, true);
    if (op === 'write') goal(repo, scope, row.nodeId, true);
  } else {
    goal(repo, scope, id, op === 'write');
    if (version != null) requireThat((scope.horizon ? scope.horizon.goals.find(g=>g.id===id) :
      repo.get('tree_nodes',id))?.revision === version,'STALE_PATH');
  }
  for (const ref of withRefs) check(repo, scope, read(ref.kind ?? 'source', ref.id ?? ref, ref.version ?? 1));
}
export function authorize(repo, scope, request) {
  try { check(repo, scope, request); return { ok: true }; }
  catch (error) { return { ok: false, reason: error.code ?? 'DENIED' }; }
}
export function changesSince(repo, cursor = 0) {
  const changes = repo.cognitionChanges(cursor);
  return { changes, cursor: changes.at(-1)?.seq ?? cursor };
}
export const receipt = (repo, batchId, groupId) =>
  repo.get('tree_cognition_receipts', receiptKey(batchId, groupId))?.result ?? null;

function evidence(repo, scope, ids, user = false) {
  requireThat(Array.isArray(ids) && ids.length, 'SOURCE_REQUIRED');
  const refs = [...new Set(ids)].map(id => {
    const source = scope.sources.find(s => s.id === id);
    requireThat(source, 'UNKNOWN_SOURCE');
    check(repo, scope, { op: 'combine', kind: 'source', id, version: source.version, withRefs: ids });
    return source.ref;
  });
  return verified(refs, scope.resolveSource, user);
}
const union = refs => [...new Map(refs.map(r => [digest(r), r])).values()];

function validatePrevious(repo, scope, group) {
  const { previous, current } = group;
  requireThat(distinct(previous.map(p => p.id)) && distinct(current.map(c => c.ref)), 'DUPLICATE_REFERENCE');
  const links = new Map(current.map(c => [text(c.ref, 'ref'), []]));
  for (const p of previous) {
    shape(p,['id','version','nodeId','action','reason','sourceRefs','parts','refs','questionActions']);
    oneOf(p.action, ['revise','keep','merge','split','disable'], 'action');
    text(p.reason,'reason');
    requireThat(typeof p.parts === 'string' ? p.parts.trim() : Array.isArray(p.parts) && p.parts.length, 'MISSING_PARTS');
    check(repo, scope, { op:'write', kind:'candidate', id:p.id, version:p.version });
    const row = repo.get('tree_items', p.id);
    requireThat(row.nodeId === p.nodeId, 'WRONG_TARGET');
    requireThat(!row.userProtected || ['revise','keep'].includes(p.action), 'USER_PROTECTED');

    const refs = evidence(repo, scope, p.sourceRefs);

    const old = repo.get('tree_item_versions', versionKey(row.id, row.activeVersion));
    if (old.sourceKind === 'user_expressed' && !['keep','revise'].includes(p.action))
      verified(refs.filter(ref => !old.sourceRefs.some(r => same(r,ref))),scope.resolveSource,true);
    const questions = boundQuestions(old);
    requireThat(Array.isArray(p.questionActions) && distinct(p.questionActions.map(a => a.id)) &&
      p.questionActions.length === questions.length, 'MISSING_QUESTION');
    for (const action of p.questionActions) {
      shape(action,['id','action'],['reason','ref']);
      requireThat(questions.some(q => q.id === action.id), 'UNKNOWN_QUESTION');
      oneOf(action.action, p.action === 'keep' ? ['keep'] : p.action === 'revise' ? ['keep','revise','close'] : ['close'], 'question action');
      if (action.action !== 'keep') text(action.reason, 'question reason');
    }
    requireThat(Array.isArray(p.refs) && distinct(p.refs) && (p.action === 'split' ? p.refs.length >= 2 :
      p.refs.length === (['keep','disable'].includes(p.action) ? 0 : 1)), 'INCOMPLETE_GROUP');
    for (const ref of p.refs) {
      requireThat(links.has(ref), 'DANGLING_REFERENCE');
      links.get(ref).push({ p, row, old, refs });
    }
  }
  return links;
}

function subscriptions(input, prior) {
  const result = [], actions = prior?.p.questionActions ?? [];
  const supplied = input.questions ?? [];
  requireThat(Array.isArray(supplied), 'INVALID_QUESTION');
  const newRefs = supplied.filter(q => !q.id).map(q => q.ref);
  requireThat(distinct(newRefs), 'DUPLICATE_QUESTION');
  for (const a of actions) {
    if (a.action === 'keep') result.push(boundQuestions(prior.old).find(q => q.id === a.id));
    if (a.action === 'revise') requireThat(a.ref && newRefs.includes(a.ref), 'MISSING_REPLACEMENT');
  }
  for (const q of supplied) {
    if (q.id) {
      const old = result.find(r => r.id === q.id);
      requireThat(old && Object.keys(q).every(k => same(q[k], old[k] ?? null)), 'QUESTION_CHANGED');
      continue;
    }
    shape(q, ['ref','question','choice'], ['clues']);
    text(q.ref,'question ref'); text(q.question,'question'); text(q.choice,'choice');
    if (q.clues != null) requireThat(typeof q.clues === 'string' || Array.isArray(q.clues) &&
      q.clues.every(c => typeof c === 'string'), 'INVALID_CLUE');
    const { ref, ...body } = q;
    result.push({ ...body, id: randomUUID() });
  }
  requireThat(distinct(result.map(q => q.question.trim())), 'DUPLICATE_QUESTION');
  return result;
}

function method(repo, id, version, content, prior) {
  const key = v => digest(['method', id, v]);
  const old = prior && repo.get('tree_methods', key(version - 1));
  if (prior) requireThat(old, 'BUNDLE_MISSING');
  if (content.short) validateShort(content.short);
  if (content.long) validateLong(content.long);
  requireThat(content.short || content.long, 'TEXT_REQUIRED');
  const hooks = (old?.hooks ?? []).map(ref => {
    const hook = repo.get('tree_hooks', digest(['hook_version', ref.id, ref.version]));
    requireThat(hook, 'BUNDLE_MISSING');
    repo.save('tree_hooks', { ...hook, enabled: false }, hook.revision);
    repo.save('tree_hooks', { ...hook, id: digest(['hook_version', ref.id, version]), version });
    return { id: ref.id, version };
  });
  repo.save('tree_methods', { scripts: [], pendingScriptRequests: [], expectation: null, evaluation:{status:'unverified',windowId:null,evidenceIds:[]},
    ...old, ...(content.servesItemId ? { servesItemId:content.servesItemId, extra:content.extra } : {}), id:key(version), itemId:id, version, short:content.short ?? null, long:content.long ?? null, hooks });
}

function cause(scope, row) {
  return { purpose:scope.purpose, cutoff:scope.cutoff ?? null, revision:(row?.revision ?? 0) + 1 };
}
function writeCurrent(repo, scope, input, parents) {
  shape(input,['ref','nodeId','kind','sourceKind','subject','reason','sourceRefs'],['content','questions','basis','dependsOn']);
  const { ref, nodeId, kind, sourceKind, subject, reason } = input;
  text(subject, 'subject'); text(reason,'reason');
  oneOf(kind, ['understanding','fact','method'], 'kind');
  oneOf(sourceKind, ['user_expressed','assistant_inferred','unknown'], 'sourceKind');
  goal(repo, scope, nodeId, true);
  requireThat(parents.every(({p}) => parents.length > 1 ? p.action === 'merge' : p.action !== 'merge'), 'INCOMPLETE_MERGE');
  const prior = parents[0]?.p.action === 'revise' ? parents[0] : null;
  const row = prior?.row, old = prior?.old;
  const refs = evidence(repo, scope, input.sourceRefs, sourceKind === 'user_expressed' && old?.sourceKind !== sourceKind);
  const references = list => {
    requireThat(Array.isArray(list),'INVALID_BASIS');
    return list.map(({id,version}) => {
      check(repo, scope, { op:'combine',kind:'candidate',id,version,withRefs:input.sourceRefs });
      return {itemId:id,version};
    });
  };
  // Derivation is immutable. Only an explicit live requirement can expire.
  const lineage = union([...parents.map(({p})=>({itemId:p.id,version:p.version})),
    ...references(input.basis ?? [])]);
  const dependencies = input.dependsOn === undefined ? old?.cognitionBasis?.basis ?? old?.model?.basis ?? [] :
    references(input.dependsOn);
  const cognitionBasis = {basis:dependencies};
  for (const parent of parents) if (nodeId !== parent.row.nodeId)
    check(repo, scope, {op:'transfer',kind:'candidate',id:parent.row.id,version:parent.old.version,withRefs:input.sourceRefs});
  const content = input.content ?? old?.content;
  if (kind === 'method') {
    if (!old || !same(content, old.content)) {
      shape(content, ['short','long','servesItemId','extra']);
      validateMethodLink(content);
      const target = repo.get('tree_items', content.servesItemId);
      requireThat(active(target) && ['fact','understanding'].includes(target.kind) &&
        repo.ancestors(nodeId).some(n => n.id === target.nodeId), 'METHOD_TARGET_INVALID');
      check(repo, scope, read('candidate', target.id, target.activeVersion));
    }
  } else text(content, 'content', 2000);
  const questions = subscriptions(input, prior);
  if (prior) {
    requireThat(kind === row.kind, 'WRONG_KIND');
    const unchanged = same(old.content, content) && sourceKind === old.sourceKind && (!old.subject || subject === old.subject);
    if (row.userProtected) requireThat(unchanged && nodeId === row.nodeId && same(dependencies,old.cognitionBasis?.basis ?? old.model?.basis ?? []), 'USER_PROTECTED');
    if (old.sourceKind === 'user_expressed' && !unchanged)
      verified(refs.filter(ref => !old.sourceRefs.some(r => same(r,ref))), scope.resolveSource, true);
    if (unchanged && row.nodeId === nodeId && same(boundQuestions(old), questions) &&
        refs.every(r=>old.sourceRefs.some(s=>same(r,s))) && !input.basis?.length &&
        same(dependencies,old.cognitionBasis?.basis ?? old.model?.basis ?? []))
      return { ref, id:row.id, version:old.version, nodeId };
  }
  // Two independently retried batches must not create a second identity from
  // the exact same claim and originals, or revive a withdrawn copy.
  if (!parents.length) {
    for (const other of repo.listByNodeIds('tree_items',[nodeId], i => i.kind === kind && i.activeVersion)) {
      const record = repo.get('tree_item_versions',versionKey(other.id,other.activeVersion));
      if (!record || !same(record.content,content) || !refs.every(r => record.sourceRefs.some(s => same(r,s)))) continue;
      requireThat(active(other), 'RETIRED_CLAIM');
      check(repo,scope,read('candidate',other.id,other.activeVersion));
      const comparable = rows => rows.map(({question,choice,clues}) => [question,choice,clues ?? null]);
      requireThat(same(comparable(questions),comparable(boundQuestions(record))) &&
        same(record.cognitionBasis?.basis ?? record.model?.basis ?? [],dependencies) &&
        same(record.lineage ?? [],lineage), 'USE_EXISTING_ITEM');
      return {ref,id:other.id,version:other.activeVersion,nodeId};
    }
  }
  const id = row?.id ?? randomUUID(), version = (old?.version ?? 0) + 1;
  const sourceList = union([...refs, ...parents.flatMap(parent => [...parent.refs, ...parent.old.sourceRefs])]);
  verified(sourceList, scope.resolveSource);
  if (kind === 'method') method(repo, id, version, content, prior);
  repo.save('tree_item_versions', { id:versionKey(id,version), itemId:id, version, content, questions,
    subject, sourceKind, sourceRefs:sourceList, reason, cognitionBasis, lineage, supersedes:old?.version ?? null });
  const originChain = row?.originChain ?? [nodeId];
  repo.save('tree_items', { originNodeId:nodeId, userProtected:false, ...row, id, kind, nodeId,
    originChain:originChain.at(-1) === nodeId ? originChain : [...originChain,nodeId],
    lifecycle:'active', activeVersion:version, validation:'unverified', cognitionCause:cause(scope,row) }, row?.revision);
  return { ref,id,version,nodeId };
}

function retire(repo, scope, p) {
  const row = repo.get('tree_items', p.id);
  for (const hook of repo.list('tree_hooks', h => h.methodId === row.id && h.enabled))
    repo.save('tree_hooks', { ...hook, enabled:false }, hook.revision);
  for (const run of repo.list('tree_script_runs', r => r.methodVersion?.itemId === row.id && !['succeeded','failed','revoked'].includes(r.state)))
    repo.save('tree_script_runs', { ...run,state:'revoked',denial:p.action }, run.revision);
  repo.save('tree_items', { ...row, lifecycle:'withdrawn', cognitionCause:cause(scope,row) }, row.revision);
}

export function commitGroup(repo, scope, group) {
  try {
    return repo.transaction(() => {
      const { groupId, previous = [], current = [] } = group;
      text(groupId,'groupId',512); text(scope.batchId,'batchId',512);
      const id = receiptKey(scope.batchId, groupId), fingerprint = digest(group);
      const existing = repo.get('tree_cognition_receipts',id);
      if (existing) {
        requireThat(existing.fingerprint === fingerprint, 'REPLAY_CONFLICT');
        return existing.result;
      }
      oneOf(scope.purpose,['extract','time','space'],'purpose');
      requireThat(scope.paths && current.length + previous.length > 0,'INCOMPLETE_GROUP');
      const links = validatePrevious(repo, scope, {previous,current});
      const items = current.map(input => writeCurrent(repo, scope, input, links.get(input.ref)));
      for (const p of previous) {
        if (p.action === 'keep') items.push({ id:p.id, version:p.version, nodeId:p.nodeId });
        if (!['revise','keep'].includes(p.action)) retire(repo, scope, p);
        if (p.action !== 'keep' && !items.some(i => i.id === p.id && i.version === p.version)) {
          for (const e of repo.list('tree_exposures', r => !r.revoked && r.itemVersions.some(v => v.itemId === p.id)))
            repo.save('tree_exposures',{ ...e, revoked:true, invalidationReason:'cognition_'+p.action },e.revision);
        }
      }
      for (const entry of items) {
        const row = repo.get('tree_items',entry.id);
        requireThat(active(row) && row.activeVersion === entry.version,'DEPENDENCY_CONFLICT');
        itemView(repo,{...scope,horizon:null},row,true);
      }
      const result = { ok:true, groupId, items, rejected:[] };
      const history = previous.map(p => ({ ...p, sourceRefs:evidence(repo,scope,p.sourceRefs) }));
      repo.save('tree_cognition_receipts',{ id,fingerprint,result,evidence:history });
      return result;
    });
  } catch (error) {
    const reason = error.code ?? 'INVALID_GROUP';
    const refs = [...(Array.isArray(group?.current) ? group.current : []).map(c => c?.ref),
      ...(Array.isArray(group?.previous) ? group.previous : []).map(p => p?.id)];
    return { ok:false,groupId:group?.groupId,items:[],reason,rejected:refs.map(ref => ({ref,reason})) };
  }
}
