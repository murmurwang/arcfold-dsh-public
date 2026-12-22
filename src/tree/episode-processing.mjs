import { submit } from './episode-submission.mjs';
import { screen } from './episode-decisions.mjs';
import { boundaryView } from './episode-horizon.mjs';
import { progressFor, updateProgress } from './episode-summary.mjs';
import { digest } from './contracts.mjs';
import { episodePrompt } from './episode-prompt.mjs';
import * as research from './cognition-inquiry.mjs';

const identity = ({ id, version }) => ({ id, version });
const same = (a,b) => a.id === b.id && a.version === b.version;
const unique = rows => [...new Map(rows.map(r => [r.id, r])).values()];
const failure = (code, unread = []) => Object.assign(new Error(code), { code, unread });
const check = (ok, code) => { if (!ok) throw failure(code); };
const authorized = (s, scope, op, kind, row, withRefs = []) =>
  s.core.authorize(s.repo, scope, { op, kind, ...identity(row), withRefs }).ok;
const combine = (s, scope, row) => authorized(s, scope, 'combine', 'candidate', row, scope.sources.map(identity));
const pickGoal = ({ id, parentId, name, description, status, revision }) =>
  ({ id, parentId, name, description: description ?? '', status, revision });
function original(s, ref) {
  let x;
  try { x = s.resolveSource(ref); } catch { return null; }
  if (!x || x.elided || x.truncated || x.revoked || x.deleted || x.sha256 !== ref.sha256) return null;
  return { id: x.id ?? digest(['native-source', ref]), version: 1, ref };
}
function material(s, source) {
  const x = s.resolveSource(source.ref);
  check(x && x.sha256 === source.ref.sha256, 'source_changed');
  return { ...identity(source), role: x.role, text: x.text, replyTo:x.replyTo ?? null, at: x.at ?? null,
    call: x.toolCallId ?? null, error: x.isError ?? null, origin: x.origin ?? null };
}
function makeScope(s,t,purpose,ids,refs,rootId) {
  const excludedRefs=s.events.filter(e=>e.seq>t.cutoff).flatMap(e=>e.refs.map(r=>digest(r)));
  check(!refs.some(r=>excludedRefs.includes(digest(r))),'FUTURE_SOURCE');
  const nodeIds = ids.filter(id => !s.allow || s.allow({ op: 'read', kind: 'goal', id }) === true);
  const scope = s.core.freezeScope(s.repo, { purpose, horizon:t.horizon, excludedRefs, batchId: t.id, cutoff: t.cutoff, rootId, nodeIds,
    writableNodeIds: nodeIds.filter(id => {
      const prior=t.horizon.goals.find(g=>g.id===id), node=s.repo.get('tree_nodes',id);
      return prior?.name===node.name && prior.description===(node.description ?? '') &&
        (!s.allow || s.allow({ op:'write',kind:'goal',id })===true);
    }),
    sources: unique(refs.map(r => original(s,r)).filter(Boolean)), resolveSource: s.resolveSource, allow: s.allow });
  scope.sources = scope.sources.filter(r => authorized(s, scope, 'read', 'source', r));
  return scope;
}
function linkEvents(scope,events) {
  const byRef = new Map();
  for (const e of events) for (const ref of e.refs) byRef.set(digest(ref),e);
  for (const r of scope.sources) {
    const e = byRef.get(digest(r.ref));
    if (e) Object.assign(r, { turnId:e.turnId,path:e.paths,nodeIds:e.nodeIds,end:e.end,at:e.at });
  }
}
function options(s,t,scope) {
  const rejected=new Set(s.repo.list('tree_jobs',j=>j.trigger?.taskId===t.id &&
    j.providerRejected===true && j.error?.code==='CONTEXT_WINDOW_EXCEEDED')
    .map(j=>digest({prompt:j.input.instructions,input:j.input.payload})));
  return { repo: s.repo, scope, rejected, capacity:s.capacity, maxBytes: s.maxBytes, checkpoint: t.checkpoint,
    saveCheckpoint: checkpoint => s.patch(t,{ checkpoint }),
    invoke: packet => {
      const scope = packet.scope;
      check(scope.nodeIds.every(id => authorized(s,scope,'read','goal',{ id })), 'scope_changed');
      const key = digest([t.id, packet.prompt, packet.input, scope.paths,scope.cutoff,scope.candidates]);
      const withRefs = scope.allow ? scope.sources.map(identity) : [];
      const checks = [...scope.sources.map(r => ({ kind:'source',op:'combine',...identity(r) })),
        ...scope.candidates.map(r => ({ kind:'candidate',op:'combine',...identity(r) }))];
      if (t.kind === 'time') for (const hit of t.matches.filter(h => scope.candidates.some(c => c.id===h.id))) {
        checks.push({ kind:'candidate',op:'transfer',...identity(scope.candidates.find(c=>c.id===hit.id)) });
        for (const f of hit.facts) for (const source of [f,...f.context])
          checks.push({ kind:'source',op:'transfer',...identity(source) });
      }
      check(checks.every(q => s.core.authorize(s.repo,scope,{ ...q,withRefs }).ok),'permission_changed');
      return s.invoke({ ...packet, scope:{...scope,checks}, key, taskId: t.id });
    },
    read({ kind,id,version }) {
      if (kind === 'history') {
        const hashes = new Set(s.events.filter(e => e.nodeIds.includes(id) && e.seq <= t.cutoff).flatMap(e => e.refs.map(r => digest(r))));
        return { ok: true, value: scope.sources.filter(r => hashes.has(digest(r.ref))).map(identity) };
      }
      const row = { id, version };
      if (!authorized(s, scope, 'read', kind, row)) return { ok: false, reason: 'read_denied' };
      const value = kind === 'source' ? scope.sources.find(x => same(x,row))
        : s.core.learningView(s.repo,scope).find(x => same(x,row));
      return value ? { ok: true, value } : { ok: false, reason: 'not_found' };
    } };
}
function observe(s,t,report) {
  const { complete, reason, calls, reads, expanded, unopened, unread } = report;
  const audit = JSON.parse(JSON.stringify({ checkpoint:report.checkpoint, complete, reason, calls, reads, expanded, unopened, unread }));
  s.patch(t,{ attempts: [...(t.attempts ?? []), audit] });
  if (!complete) throw failure(reason ?? 'unread',unread);
}
async function commit(s,t,scope,groups,progress=null,decisions=null) {
  check(Array.isArray(groups),'invalid_groups');
  await submit(s,t,scope,decisions ?? [{groups}],progress,options,observe);
  if (progress) {
    const {part,summaries,input}=progress;
    if (summaries.length) {
      const turns=t.eventIds.map(id=>eventInput(s,s.repo.get('tree_episode_events',id),scope));
      updateProgress(s.repo,scope,{...input,part,turns},summaries);
    }
    s.patch(t,{submission:null,extractedParts:[...(t.extractedParts ?? []),part]});
  }
}
function transfer(s,t,scope,matches,opened,newIds) {
  check(Array.isArray(matches),'invalid_matches');
  const hits = structuredClone(t.hits ?? []), denied = [], invalid=[];
  for (const m of matches) try {
    check(m && typeof m.fact === 'string' && m.fact.trim() && typeof m.reason === 'string' && m.reason.trim() &&
      Array.isArray(m.sourceIds) && m.sourceIds.some(id => newIds.has(id)) &&
      m.sourceIds.every(id => scope.sources.some(r => r.id === id)), 'invalid_evidence');
    const item = opened.find(i => same(i,m));
    check(item,'not_expanded');
    check(authorized(s,scope,'read','candidate',item),'stale_candidate');
    const facts = scope.sources.filter(r => m.sourceIds.includes(r.id));
    if (!authorized(s,scope,'transfer','candidate',item,facts.map(identity)) ||
        !facts.every(f => authorized(s,scope,'transfer','source',f))) {
      denied.push({ ...identity(m), reason:'transfer_denied' }); continue;
    }
    let hit = hits.find(i => same(i,item));
    if (!hit) hits.push(hit = { ...identity(item), rootId: s.root(item.nodeId), facts: [] });
    for (const f of facts) if (newIds.has(f.id) && !hit.facts.some(r => same(f,r)))
      hit.facts.push({ ...f, reason:m.reason, fact:m.fact, context:facts.filter(x => !newIds.has(x.id)) });
  } catch (err) {
    if (!['invalid_evidence','not_expanded'].includes(err.code)) throw err;
    invalid.push({proposal:m,reason:err.code});
  }
  s.patch(t,{ hits, denied: [...(t.denied ?? []), ...denied] });
  return invalid;
}
function eventInput(s,e,scope) {
  const sources = e.refs.map(ref => scope.sources.find(r => digest(r.ref) === digest(ref)));
  check(sources.length && sources.every(Boolean),'unavailable_source');
  return { turnId:e.turnId, seq:e.seq, at:e.at, paths:e.paths, end:e.end, lateFor:e.lateFor ?? null,
    sources:sources.map(r => material(s,r)) };
}
const bytes = x => Buffer.byteLength(JSON.stringify(x));
function partition(turns,limit) {
  const parts = [];
  for (const turn of turns) {
    if (bytes(turn) <= limit) {
      if (parts.length && bytes([...parts.at(-1),turn]) <= limit) parts.at(-1).push(turn);
      else parts.push([turn]);
      continue;
    }
    for (const src of turn.sources) {
      const available = limit - bytes({ ...turn, sources:[{ ...src,text:'' }] }) - 200;
      check(available > 8,'capacity');
      const chunks = [];
      let text = '', size = 0;
      for (const ch of src.text) {
        const n = bytes(ch)-2;
        if (size+n > available) { chunks.push(text); text=''; size=0; }
        text += ch; size+=n;
      }
      chunks.push(text);
      chunks.forEach((text,i) => parts.push([{ ...turn,sources:[{ ...src,text,fragment:i+1,total:chunks.length }] }]));
    }
  }
  return parts;
}
function project({ sourceRefs, ...item }) { return item; }
function directory(item,rootId) {
  const { id,version,nodeId,content,questions } = item;
  return { id,version,nodeId,rootId, judgment: typeof content === 'string' ? content : content.short,
    questions: questions.map(q => q.question) };
}
async function readPart(s,t,scope,input,candidates,path,extract,match,newIds,token) {
  const items = candidates.filter(i => path.has(i.nodeId));
  const others = candidates.filter(i => !path.has(i.nodeId));
  const payload = { ...input, duties:[...(extract ? ['extract'] : []),...(match ? ['match'] : [])],
    items:items.map(project),directory:others.map(i => directory(i,s.root(i.nodeId))) };
  if (!extract) { delete payload.progress; delete payload.existing; delete payload.writableNodeIds; }
  const multipart = input.parts > 1;
  const carryKey = digest(token.candidates);
  const prior = t.partial?.[carryKey];
  if (multipart && prior) {
    if (prior.part !== input.part-1 || !prior.seen.every(id => scope.sources.some(x => x.id === id)))
      throw failure('changed_fragment_scope');
    payload.provisional = prior.output;
    for (const id of prior.seen) newIds.add(id);
  }
  const prompt = episodePrompt(extract,match,s.core.cognitionPrompt) + (multipart ?
    '\n按 part / parts 顺序读同一批原件，fragment / total 表示同一条消息的续片。provisional 是前片暂存的两份结果，不能当成新证据。继续分别核查，保留原件编号和未完条件，随本片返回累积结果。最后一片才生效。' : '');
  const opts = { ...options(s,t,scope),input:payload,prompt,candidates:others.map(identity) };
  const report = await (s.reader ?? research.runWithReads)(opts);
  observe(s,t,report);
  const { groups,matches } = report.result;
  if (multipart && input.part < input.parts) {
    check(!extract || Array.isArray(groups),'invalid_groups');
    check(!match || Array.isArray(matches),'invalid_matches');
    const output = { ...(extract ? {groups,summaries:report.result.summaries ?? []} : {}), ...(match ? {matches} : {}) };
    s.patch(t,{ partial:{...t.partial,[carryKey]:{part:input.part,seen:[...newIds],output,
      expanded:unique([...(prior?.expanded ?? []),...(report.expanded ?? [])])}} });
    return;
  }
  const errors = [];
  if (match) try {
    const disclosed = new Set([...newIds,...(input.background?.sources ?? []).map(r => r.id),
      ...(report.reads ?? []).filter(r => r.kind === 'source').map(r => r.id)]);
    const matchedScope = { ...scope,sources:scope.sources.filter(r => disclosed.has(r.id)) };
    const opened=[...items,...others.filter(i=>[...(prior?.expanded ?? []),...(report.expanded ?? [])].some(r=>same(i,r)))];
    const invalid=transfer(s,t,matchedScope,matches,opened,newIds);
    if (invalid.length) {
      // A bad reference cannot undo validated matches. Give the model the
      // failed subset, not a request to repeat extraction or accepted work.
      const retry={...payload,duties:['match'],reconsiderMatches:invalid};
      for (const key of ['existing','progress','writableNodeIds','provisional']) delete retry[key];
      const revised=await (s.reader ?? research.runWithReads)({...opts,input:retry,
        prompt:episodePrompt(false,true,'')+'\n仅复核 reconsiderMatches 中无法执行的匹配，核对原件、编号和版本。可继续回查。撤回全部未决匹配时交空 matches。'});
      observe(s,t,revised);
      for (const r of revised.reads ?? []) if (r.kind==='source') disclosed.add(r.id);
      const allowed=scope.sources.filter(r=>disclosed.has(r.id));
      const remaining=transfer(s,t,{...scope,sources:allowed},revised.result.matches,
        [...opened,...others.filter(i=>revised.expanded.some(r=>same(r,i)))],newIds);
      s.patch(t,{matchCorrections:[...(t.matchCorrections ?? []),{invalid,output:revised.result,remaining}]});
      if (remaining.length) throw failure('invalid_matches',remaining);
    }
    s.patch(t,{ matched:[...(t.matched ?? []),token] });
  } catch (err) { errors.push(err); }
  if (extract) try {
    const allowed = new Set(input.existing.map(i => i.id));
    const write = { ...scope,purpose:'extract',nodeIds:[...path],paths:Object.fromEntries([...path].map(id=>[id,scope.paths[id]])),writableNodeIds:input.writableNodeIds,
      candidates:scope.candidates.filter(c => allowed.has(c.id)) };
    const seen = new Set([...input.turns,...(input.background ? [input.background] : [])].flatMap(turn => turn.sources.map(r => r.id)));
    for (const id of newIds) seen.add(id);
    for (const r of report.reads ?? []) if (r.kind === 'source') seen.add(r.id);
    check(Array.isArray(groups),'invalid_groups');
    const decision=screen(groups,input.existing,[...seen]);
    decision.access.readable=write.sources.map(r=>r.id);
    await commit(s,t,write,groups,{part:input.part,summaries:report.result.summaries ?? [],input:{progress:input.progress}},[decision]);
  } catch (err) { errors.push(err); }
  if (errors.length) throw errors[0];
}

export async function processBatch(s,t,events) {
  const first = events[0];
  if (t.submission) {
    const {scope,groups,progress}=t.submission;
    await commit(s,t,{...scope,allow:s.allow,resolveSource:s.resolveSource},groups,progress);
  }
  const path = new Set((first.paths ?? first.nodeIds.map(id => s.repo.ancestors(id).map(n => n.id))).flat());
  const frozen=boundaryView(s,t);
  const ids=frozen.map(g=>g.id);
  const rootId = s.root(first.nodeIds[0]);
  const previous = s.events.filter(e => e.seq < first.seq && !e.lateFor && e.sessionId === first.sessionId &&
    e.nodeIds.some(id => first.nodeIds.includes(id)) && (!s.allow ||
      (e.paths ?? [e.nodeIds]).flat().every(id => s.allow({op:'read',kind:'goal',id}) === true)));
  const refs = events.flatMap(e => e.refs);
  const scope = makeScope(s,t,'match',ids,[...refs,...previous.flatMap(e => e.refs)],rootId);
  scope.writableNodeIds=scope.writableNodeIds.filter(id=>path.has(id));
  check([...path].every(id => scope.nodeIds.includes(id)), 'path_denied');
  scope.sources = scope.sources.filter(x => authorized(s,scope,'combine','source',x));
  linkEvents(scope,[...previous,...events]);
  const turns = events.map(e => eventInput(s,e,scope));
  const prior = previous.at(-1);
  const background = prior && prior.refs.every(ref => scope.sources.some(r => digest(r.ref) === digest(ref))) ?
    eventInput(s,prior,scope) : null;
  const rows = s.core.learningView(s.repo,scope).filter(r=>!Object.values(t.committed ?? {}).flat().some(i=>i.id===r.id));
  scope.candidates = rows.map(identity);
  const existing = rows.filter(r => path.has(r.nodeId) && combine(s,scope,r));
  const candidates = rows.filter(r => r.questions.length && combine(s,scope,r) && (!t.only || same(t.only,r)) &&
    (!t.only || !r.sourceRefs.some(ref => refs.some(f => digest(f) === digest(ref)))));
  candidates.sort((a,b) => Number(s.root(a.nodeId) !== rootId) - Number(s.root(b.nodeId) !== rootId));
  const progress = t.only ? [] : progressFor(s.repo,scope,first.nodeIds)
    .filter(r=>frozen.find(g=>g.id===r.nodeId)?.summary===r.base);
  const fixed = { progress, cutoff:t.cutoff, background, goals:[...path].map(id => pickGoal(frozen.find(g=>g.id===id))),
    writableNodeIds:scope.writableNodeIds.filter(id => path.has(id)),existing:existing.map(project),
    history:previous.flatMap(e => e.refs.map(ref => scope.sources.find(r => digest(r.ref) === digest(ref))).filter(Boolean)
      .map(r => ({ ...identity(r),turnId:e.turnId,at:e.at }))) };
  const full = { ...fixed, turns, part:1,parts:1,duties:t.only?['match']:['extract',...(candidates.length?['match']:[])],
    items:candidates.filter(i=>path.has(i.nodeId)).map(project),
    directory:candidates.filter(i=>!path.has(i.nodeId)).map(i=>directory(i,s.root(i.nodeId))) };
  const estimate=research.estimateEpisode({...options(s,t,scope),input:full,
    prompt:episodePrompt(!t.only,!!candidates.length,s.core.cognitionPrompt),candidates});
  const limit = estimate.ok ? Infinity : s.maxBytes ?? Math.floor(bytes(full) *
    Math.min(1,(estimate.inputLimit ?? Infinity)/(estimate.input || 1),(estimate.transport ?? Infinity)/(estimate.bodyBytes || 1)));
  const overhead = bytes(fixed) + bytes(episodePrompt(!t.only,!!candidates.length,s.core.cognitionPrompt)) + 1000;
  const parts = partition(turns,Math.max(0,Math.floor((limit-overhead)*0.8)));
  const partSize = parts.reduce((n,p) => Math.max(n,bytes(p)),0);
  let error;
  for (const [index,part] of parts.entries()) {
    const input = { ...fixed,turns:part,part:index+1,parts:parts.length };
    const newIds = new Set(part.flatMap(turn => turn.sources.map(r => r.id)));
    let extract = !t.only && !t.extractedParts?.includes(index+1);
    const batches = [[]];
    let used = overhead + partSize;
    for (const row of candidates) {
      if (t.matched?.some(token => token.part === index+1 && token.candidates.some(r => same(r,row)))) continue;
      const cost = bytes(path.has(row.nodeId) ? project(row) : directory(row,s.root(row.nodeId)))+1;
      if (used+cost > limit) {
        batches.push([]);
        used = partSize + bytes(episodePrompt(false,true,'')) + 1000 + bytes({ ...fixed,existing:[] });
      }
      batches.at(-1).push(row); used += cost;
    }
    for (const batch of batches) {
      const match = !!batch.length;
      if (!match && !extract) continue;
      const batchScope = { ...scope,purpose:match ? 'match':'extract', writableNodeIds:extract ? scope.writableNodeIds : [],
        candidates:unique([...batch,...(extract ? existing : [])]).map(identity) };
      const token = { part:index+1,candidates:batch.map(identity) };
      if (t.partial?.[digest(token.candidates)]?.part >= index+1) { extract=false; continue; }
      try { await readPart(s,t,batchScope,input,batch,path,extract,match,newIds,token); }
      catch (err) { if (index+1 < parts.length) throw err; error ??= err; }
      extract = false;
    }
  }
  if (!error || t.matched?.length || t.hits?.length) {
    for (const rootId of new Set((t.hits ?? []).map(h => h.rootId))) {
      const prior = s.tasks.filter(x => x.parent === t.id && x.rootId === rootId).flatMap(x => x.matches);
      const matches = t.hits.filter(h => h.rootId === rootId).map(h => ({ ...h,
        facts:h.facts.filter(f => !prior.some(p => same(p,h) && p.facts.some(old => same(old,f)))) })).filter(h => h.facts.length);
      if (matches.length) s.enqueue('time',[t.id,rootId,digest(matches)],{ rootId, matches, cutoff:t.cutoff,parent:t.id });
    }
  }
  if (error) throw error;
  s.patch(t,{ extracted:!t.only, matchedAll:true, partial:{} });
}

export async function researchRoot(s,t) {
  if (t.submission) {
    const {scope,groups}=t.submission;
    return commit(s,t,{...scope,allow:s.allow,resolveSource:s.resolveSource},groups);
  }
  const frozen=boundaryView(s,t);
  const ids=frozen.map(g=>g.id).filter(id=>s.root(id)===t.rootId);
  const history = s.events.filter(e => e.seq <= t.cutoff && e.nodeIds.some(id => ids.includes(id)));
  const matches = structuredClone(t.matches ?? []);
  const incoming = matches.flatMap(m => m.facts.flatMap(f => [f,...f.context]));
  const scope = makeScope(s,t,t.kind,ids,incoming.map(f => f.ref),t.rootId);
  check(scope.nodeIds.includes(t.rootId),'root_denied');
  // A completed extraction or a sibling task can revise the matched item
  // before this pass begins. Keep the original match and show both versions.
  scope.horizon=structuredClone(t.horizon);
  for (const match of matches) {
    const saved=scope.horizon.versions[match.id], row=s.repo.get('tree_items',match.id);
    if (!saved || row?.activeVersion===match.version || row?.lifecycle!=='active' ||
        row.userProtected || !ids.includes(row.nodeId) || !scope.nodeIds.includes(saved.nodeId) ||
        !Number.isInteger(row.cognitionCause?.cutoff) || row.cognitionCause.cutoff>t.cutoff) continue;
    const old=s.repo.get('tree_item_versions',digest(['item_version',match.id,match.version]));
    if (!old || old.sourceRefs.some(r=>!original(s,r) || scope.excludedRefs.includes(digest(r))) ||
        s.allow && (!s.allow({op:'read',kind:'candidate',...identity(match),purpose:t.kind,rootId:t.rootId}) ||
          old.sourceRefs.some(r=>!s.allow({op:'use',kind:'candidate',...identity(match),sourceRef:r,purpose:t.kind,rootId:t.rootId})))) continue;
    match.matchedVersion={version:match.version,nodeId:saved.nodeId,content:old.content,questions:old.questions ?? []};
    match.version=row.activeVersion;
    scope.horizon.versions[row.id]={version:match.version,nodeId:row.nodeId,protected:false};
  }
  const goals = scope.nodeIds.map(id => pickGoal(frozen.find(g=>g.id===id)));
  const items = s.core.learningView(s.repo,scope);
  const unavailable=Object.entries(scope.horizon.versions).filter(([id,v])=>ids.includes(v.nodeId) &&
    !items.some(i=>i.id===id && i.version===v.version)).map(([id,v])=>({id,version:v.version}));
  if (unavailable.length) s.patch(t,{unavailable});
  if (t.kind==='space' && unavailable.some(v=>t.changes?.some(c=>c.itemId===v.id) &&
      s.repo.get('tree_items',v.id)?.activeVersion!==v.version))
    throw failure('stale-space',unavailable);
  const refs = [...items.flatMap(i => i.sourceRefs),...history.filter(e => e.nodeIds.every(id => scope.nodeIds.includes(id))).flatMap(e => e.refs)];
  scope.sources = unique([...scope.sources,...refs.map(r => original(s,r)).filter(Boolean)]);
  scope.sources = scope.sources.filter(r => authorized(s,scope,'read','source',r));
  linkEvents(scope,[...history,...s.events.filter(e => e.seq<=t.cutoff && incoming.some(f => e.refs.some(r => r.sha256 === f.ref.sha256)))]);
  scope.candidates = items.map(identity);
  for (const m of matches) {
    check(authorized(s,scope,'transfer','candidate',m,m.facts.map(identity)) &&
      m.facts.every(f => authorized(s,scope,'transfer','source',f)), 'transfer_revoked');
  }
  const report = await (s.research ?? research.runResearch)({ ...options(s,t,scope),mode:t.kind,
    goals,items,matches,changes:t.changes ?? [] });
  observe(s,t,report);
  await commit(s,t,scope,report.result.groups,null,report.result.decisions ?? [report.result]);
}
