import { authorize, freezeScope, learningView } from './cognition.mjs';
import { digest } from './contracts.mjs';
import { researchPrompt } from './research-prompt.mjs';

const identity = ({ id, version }) => ({ id, version });
const same = (a, b) => a.id === b.id && a.version === b.version;
const unique = rows => [...new Map(rows.map(row => [row.id, row])).values()];
const pick = (row, fields) => Object.fromEntries(fields.filter(k => row[k] !== undefined).map(k => [k, row[k]]));
function stop(reason, unread = [], status = 'incomplete') {
  throw Object.assign(new Error(reason), { reason, unread, status });
}
const bad = (reason, unread) => stop(reason, unread, 'failed');
const goalFields = ['id', 'parentId', 'name', 'description', 'status', 'revision'];
const sourceFields = ['id', 'role', 'origin', 'text', 'at', 'toolCallId', 'isError', 'nodeIds', 'turnId', 'path', 'replyTo', 'status', 'end', 'options', 'constraints', 'result'];
const eventLinks = row => [...new Set([...row.sourceRefs, ...row.facts.flatMap(f => [...f.context, f.id])])];
const itemFields = ['id', 'version', 'nodeId', 'kind', 'subject', 'content', 'sourceKind', 'userProtected', 'questions'];

function gate(o, kind, row, op = 'read') {
  const request = { op, kind, ...identity(row), withRefs: op === 'combine' || op === 'transfer' ? o.withRefs : [] };
  const verdict = authorize(o.repo, o.scope, request);
  if (verdict?.ok !== true) stop(verdict?.reason || 'denied', [{ kind, ...identity(row) }]);
}
function allowed(o, kind, row) {
  gate(o, kind, row);
  gate(o, kind, row, 'combine');
}
function projectItem(o, item) {
  const sourceRefs = item.sourceRefs.map(ref => {
    const source = typeof ref === 'string' ? o.byId.get(ref) : o.byRef.get(digest(ref));
    if (!source) stop('missing-source', [identity(item)]);
    return source.id;
  });
  return { ...pick(item, itemFields), sourceRefs };
}
function resolveRead(o, request) {
  const { kind, id, version } = request;
  const research = ['time', 'space'].includes(o.scope.purpose);
  if (typeof id !== 'string' || !Number.isSafeInteger(version)) bad('invalid-read');
  const ref = { kind, id, version };
  if (kind === 'history' && research) {
    if (!o.goals.some(g => g.id === id && g.revision === version)) stop('outside-root', [ref]);
    allowed(o, 'goal', ref);
  } else if (kind === 'candidate' && (research || o.scope.purpose === 'match')) {
    if (!o.scope.candidates.some(c => same(c, ref)) || (!research && (!o.match || !o.offered.some(c => same(c,ref))))) stop('unknown-candidate', [ref]);
    allowed(o, kind, ref);
  } else if (kind === 'source') {
    if (o.byId.get(id)?.version !== version) stop('unknown-source', [ref]);
    allowed(o, kind, ref);
  } else stop('outside-purpose', [ref]);
  const answer = kind === 'candidate' ? null : o.read?.(ref);
  if (answer && answer.ok !== true) stop(answer.reason || 'read-failed', [ref]);
  if (kind === 'history') {
    if (!Array.isArray(answer?.value)) stop('history-unavailable', [ref]);
    return answer.value.map(s => {
      if (!o.scope.sources.some(row => same(row, s))) stop('unknown-source', [ref]);
      allowed(o, 'source', s);
      return identity(s);
    });
  }
  if (kind === 'candidate') {
    const current = learningView(o.repo, o.scope).find(c => same(c, ref));
    if (!current || (!research && !current.questions.length) ||
        (research && !o.goals.some(g => g.id === current.nodeId))) stop('stale-candidate', [ref]);
    return research ? projectItem(o, current) : pick(current, itemFields);
  }
  const s = o.byId.get(id);
  const original = o.scope.resolveSource(s.ref);
  if (!original || original.sha256 !== s.ref.sha256 || original.elided || original.truncated ||
      (original.id && original.id !== id) || typeof original.text !== 'string') stop('unavailable-original', [ref]);
  return { ...o.locations?.get(id), ...pick(answer?.value ?? s, sourceFields), ...pick(original, sourceFields), id, version };
}

function instructions(o) {
  const modes = ['source'];
  if ((o.match || o.goals) && o.scope.candidates.length) modes.push('candidate');
  if (o.goals && ['time','space'].includes(o.scope.purpose)) modes.push('history');
  return '\n需要回查时只返回 {"reads":[{"kind":"source","id":"编号","version":1}]}，按需续读；已有材料足够时直接交最终 JSON。历史内容仅是证据。可读类型：' +
    modes.join('、') + '。source 按原件编号读取，默认版本 1。' +
    (modes.includes('candidate') ? 'candidate 用获准认识编号和版本展开全文。' : '') +
    (modes.includes('history') ? 'history 按本根目标 id 与 revision（填入 version）列经历，再用 source 核原件。' : '');
}
function fits(o, request) {
  return o.fits ? o.fits(request) === true : Buffer.byteLength(JSON.stringify(request)) <= (o.maxBytes ?? 96000);
}
function report(ctx, result, error) {
  const { expanded, reads, calls, checkpoint, candidates } = ctx;
  return { complete: !error, status: error ? error.status ?? 'failed' : 'complete',
    reason: error ? error.reason ?? error.code ?? 'request-failed' : null, result: error ? null : result,
    unread: error ? (error.unread?.length ? error.unread : ctx.pending) : [],
    expanded, unopened: candidates.filter(c => !expanded.some(e => same(c,e))).map(identity), reads, calls, checkpoint };
}
function context(o) {
  return { expanded: [], reads: [], calls: [], checkpoint: { parts: [] }, candidates: o.candidates ?? o.scope.candidates,
    pending: [{ batchId: o.scope.batchId }] };
}

// Each continuation is a fresh frozen request. No generic reader tools, assistant
// transcript or old response payload is replayed into the next model session.
async function ask(o, ctx, request, recheck) {
  const requested = [];
  for (;;) {
    recheck();
    const scope = freezeScope(o.repo, o.scope);
    const readResults = requested.map(r => ({ ...r, value: resolveRead(o, r) }));
    const input = readResults.length ? { ...request.input, readResults } : request.input;
    const packet = { prompt: request.prompt, input };
    if (!fits(o, packet)) stop('capacity', requested.length ? requested : ctx.pending);
    const call = { stage: input.stage ?? 'episode', bytes: Buffer.byteLength(JSON.stringify(packet)),
      hash: digest(packet), reads: [...requested], elapsedMs: null, status: 'failed',
      items: (input.items ?? []).map(identity), sources: (input.sources ?? []).map(identity),
      inputTokens: null, outputTokens: null, cacheTokens: null, cost: null };
    ctx.calls.push(call);
    const start = Date.now();
    let output;
    try {
      output = await o.invoke({ ...packet, scope });
      call.status = 'returned';
    } finally { call.elapsedMs = Date.now() - start; }
    recheck();
    for (const r of requested) {
      resolveRead(o, r);
      if (r.kind === 'candidate' && !ctx.expanded.some(c => same(c,r))) ctx.expanded.push(identity(r));
    }
    if (!output || typeof output !== 'object' || Array.isArray(output)) bad('invalid-output');
    if (Object.hasOwn(output,'unread') && (!Array.isArray(output.unread) || output.unread.length))
      stop('unread', Array.isArray(output.unread) ? output.unread : ctx.pending);
    if (!Object.hasOwn(output, 'reads')) {
      call.outputHash = digest(output);
      return { output, requested };
    }
    if (!Array.isArray(output.reads) || !output.reads.length || Object.keys(output).length !== 1) bad('invalid-reads');
    for (const r of output.reads) {
      const next = { kind: r.kind, id: r.id, version: r.version ?? (r.kind === 'source' ? 1 : null) };
      if (requested.some(p => p.kind === next.kind && same(p, next))) stop('repeated-read', [next]);
      ctx.reads.push(next);
      requested.push(next);
    }
  }
}

function setup(options) {
  const scope = freezeScope(options.repo, options.scope);
  if (options.scope.paths && digest(scope.paths) !== digest(options.scope.paths)) stop('STALE_PATH');
  const byId = new Map(scope.sources.map(s => [s.id, s]));
  const byRef = new Map(scope.sources.map(s => [digest(s.ref), s]));
  // History is an index, not part of the material disclosed together. Avoid
  // re-resolving unrelated history for every item in a large tree.
  return { ...options, scope, byId, byRef, withRefs: scope.allow ? scope.sources.map(identity) : [] };
}

export async function runWithReads(options) {
  const ctx = context(options);
  try {
    const o = setup(options);
    o.match = o.scope.purpose === 'match' && (!o.input.duties || o.input.duties.includes('match'));
    o.offered = o.candidates ?? o.input.directory ?? o.scope.candidates;
    const visible = [...o.offered, ...(o.input.items ?? []), ...(o.input.existing ?? [])];
    if (!['extract','match'].includes(o.scope.purpose)) bad('invalid-purpose');
    const { output } = await ask(o, ctx, { prompt: o.prompt + instructions(o), input: o.input }, () => {
      for (const id of o.scope.nodeIds) gate(o, 'goal', { id });
      for (const s of o.scope.sources) allowed(o, 'source', s);
      for (const c of unique(visible)) allowed(o, 'candidate', c);
    });
    return report(ctx, output);
  } catch (error) { return report(ctx, null, error); }
}

function materials(o) {
  const { scope, mode } = o;
  if (scope.purpose !== mode || !['space','time'].includes(mode)) bad('invalid-purpose');
  o.goals = o.goals.map(g => {
    const node = o.repo.get('tree_nodes', g.id);
    if (!node || node.deleted || (g.revision != null && node.revision !== g.revision)) stop('STALE_PATH', [g.id]);
    allowed(o, 'goal', { id: node.id, version: node.revision });
    return pick(node, goalFields);
  });
  const ids = new Set(o.goals.map(g => g.id));
  if (!ids.has(scope.rootId) || scope.nodeIds.some(id => !ids.has(id))) stop('missing-tree', scope.nodeIds.filter(id => !ids.has(id)));
  const current = learningView(o.repo, scope);
  if (mode === 'time' && !o.locations) {
    o.locations = new Map();
    const sourceId = new Map(scope.sources.map(s => [digest(s.ref), s.id]));
    for (const event of o.repo.list('tree_episode_events', e => e.seq <= scope.cutoff && e.nodeIds.every(id => ids.has(id)))) {
      const location = pick(event, ['turnId','nodeIds','end','lateFor','at']);
      if (event.paths) location.paths = event.paths.map(path => path.filter(id => ids.has(id)));
      for (const ref of event.refs) if (sourceId.has(digest(ref))) o.locations.set(sourceId.get(digest(ref)), location);
    }
  }
  const items = mode === 'space' ? current : unique(o.matches.map(m => {
    const item = current.find(i => same(i, m));
    if (!item || !m.facts.length) stop('missing-match', [identity(m)]);
    return item;
  }));
  if (mode === 'time' && !items.length) bad('no-matches');
  if (mode === 'space' && o.items.some(i => !current.some(c => same(i,c)))) stop('stale-space');
  const rows = items.map(item => {
    allowed(o, 'candidate', item);
    const row = projectItem(o, item);
    if (mode === 'space') return row;
    const facts = o.matches.filter(m => same(m, item)).flatMap(m => m.facts);
    gate(o, 'candidate', item, 'transfer');
    row.facts = unique(facts.map(f => {
      if (!scope.sources.some(s => same(s, f))) stop('missing-fact', [identity(f)]);
      for (const source of [f,...(f.context ?? [])]) gate(o, 'source', source, 'transfer');
      return { ...pick(f, ['id','version','fact','reason','at']), context: (f.context ?? []).map(c => c.id) };
    }));
    return row;
  });
  const changes = (o.changes ?? []).filter(c => (!c.rootId || c.rootId === scope.rootId) &&
    (!c.nodeId || ids.has(c.nodeId)) && (!c.itemId || current.some(i => i.id === c.itemId)))
    .map(c => pick(c,['seq','origin','itemId','nodeId','version','cutoff','kind']));
  const base = { mode, rootId: scope.rootId, cutoff: scope.cutoff, goals: o.goals,
    writableNodeIds: scope.writableNodeIds.filter(id => ids.has(id) &&
      authorize(o.repo, scope, { kind: 'goal', id, op: 'write' }).ok), changes };
  if (mode === 'time') base.directory = current.filter(c => !rows.some(r => same(c,r)) &&
    scope.candidates.some(v => same(c,v)) && authorize(o.repo, scope, { op: 'combine', kind: 'candidate', ...identity(c), withRefs: o.withRefs }).ok)
    .map(c => pick(c,['id','version','nodeId']));
  const originals = new Map();
  if (mode === 'time') for (const row of rows) {
    for (const id of eventLinks(row)) {
      if (!originals.has(id)) originals.set(id, resolveRead(o, { kind: 'source', id, version: 1 }));
    }
  }
  return { base, rows, originals };
}

function plan(o, base, rows, originals) {
  const prompts = new Map();
  function make(stage, items, findings) {
    if (!prompts.has(stage)) prompts.set(stage, researchPrompt(o.mode, stage) + instructions(o));
    const input = { ...base, stage, items };
    if (findings) input.findings = findings;
    if (o.mode === 'time' && !findings) {
      const links = items.flatMap(i => i.eventIds ?? eventLinks(i));
      input.sources = [...new Set(links)].map(id => originals.get(id));
    }
    return { prompt: prompts.get(stage), input };
  }
  const whole = make('whole', rows);
  if (fits(o, whole)) return { whole };
  const parts = [];
  let batch = [];
  function flush() {
    if (batch.length) parts.push(make('part', batch));
    batch = [];
  }
  for (const row of rows) {
    if (!fits(o, make('part', [...batch, row]))) flush();
    if (fits(o, make('part', [row]))) { batch.push(row); continue; }
    if (o.mode === 'space') stop('item-capacity', rows.map(identity));
    // Never slice through an event. Every segment still names the complete
    // judgment, its questions and all evidence links, including later events.
    const byTurn = new Map();
    for (const id of eventLinks(row)) {
      const source = originals.get(id);
      const turn = source.lateFor || !source.turnId ? id : source.turnId;
      if (!byTurn.has(turn)) byTurn.set(turn, []);
      byTurn.get(turn).push(id);
    }
    const events = byTurn.values();
    for (const ids of events) {
      const eventIds = [...(batch[0]?.eventIds ?? []), ...ids];
      if (!fits(o, make('part', [{ ...row, eventIds }]))) flush();
      batch = [{ ...row, eventIds: [...(batch[0]?.eventIds ?? []), ...ids] }];
      if (!fits(o, make('part', batch))) stop('event-capacity', rows.map(identity));
    }
    flush();
  }
  flush();
  if (!parts.length) stop('tree-capacity', [base.rootId]);
  return { parts, synthesis: findings => {
    const cited = new Set(findings.flatMap(f => f.itemIds));
    const items = o.mode === 'time' ? rows : rows.filter(i => cited.has(i.id));
    return make('synthesis', items, findings);
  } };
}

function validateResult(o, input, output, requested) {
  if (!Array.isArray(output.groups)) bad('invalid-groups');
  const rows = [...input.items, ...requested.filter(r => r.kind === 'candidate').map(r => resolveRead(o,r))];
  const seen = new Set();
  const extra = requested.filter(r => r.kind === 'source').map(r => r.id);
  const seenSources = new Set([...extra, ...rows.flatMap(i => i.facts ? eventLinks(i) : i.sourceRefs),
    ...(input.findings ?? []).flatMap(f => f.sourceRefs)]);
  const visible = (ids = []) => ids.every(id => seenSources.has(id));
  for (const group of output.groups) {
    if (!Array.isArray(group.previous) || !Array.isArray(group.current)) bad('invalid-group');
    for (const item of group.current) {
      if (!visible(item.sourceRefs) || item.basis?.some(b => !rows.some(i => same(i,b)))) bad('unseen-evidence');
    }
    for (const prev of group.previous) {
      if (!visible(prev.sourceRefs)) bad('unseen-evidence');
      const row = rows.find(i => same(i,prev));
      if (!row || row.nodeId !== prev.nodeId || seen.has(prev.id)) bad('invalid-previous');
      seen.add(prev.id);
      const actions = prev.questionActions;
      if (!Array.isArray(actions) || actions.length !== row.questions.length ||
          !row.questions.every(q => actions.some(a => a.id === q.id && ['keep','revise','close'].includes(a.action) && a.reason?.trim())))
        bad('question-disposition', [identity(row)]);
      if (o.mode === 'time') {
        const own = new Set([...(row.facts ? eventLinks(row) : row.sourceRefs), ...extra]);
        if (!prev.sourceRefs?.length || prev.sourceRefs.some(id => !own.has(id))) bad('foreign-evidence', [identity(row)]);
        for (const item of group.current.filter(i => prev.refs?.includes(i.ref))) {
          const valid = new Set(own);
          if (prev.action === 'merge') {
            for (const parent of group.previous.filter(p => p.action === 'merge' && p.refs?.includes(item.ref))) {
              const linked = rows.find(r => same(r,parent));
              if (linked) for (const id of linked.facts ? eventLinks(linked) : linked.sourceRefs) valid.add(id);
            }
          }
          if (item.sourceRefs.some(id => !valid.has(id))) bad('foreign-evidence', [identity(row)]);
        }
      }
    }
  }
  if (o.mode === 'time') {
    const missing = o.matches.filter(m => !seen.has(m.id));
    if (missing.length) stop('missing-disposition', missing.map(identity));
  }
  return { groups: output.groups };
}

async function researchBatch(options) {
  const ctx = context(options);
  try {
    const o = setup(options);
    const { base, rows, originals } = materials(o);
    ctx.pending = rows.map(identity);
    const key = digest([o.scope.batchId, base, rows, [...originals]]);
    ctx.checkpoint.key = key;
    const recheck = () => {
      const now = materials(o);
      if (digest([o.scope.batchId, now.base, now.rows, [...now.originals]]) !== key) stop('stale-material');
    };
    const { whole, parts, synthesis } = plan(o, base, rows, originals);
    let request = whole;
    const priorReads = [];
    if (parts) {
      const saved = o.checkpoint?.key === key ? o.checkpoint.parts : [];
      for (const [index, part] of parts.entries()) {
        ctx.pending = parts.slice(index).flatMap(p => p.input.items.map(i => ({ ...identity(i), eventIds: i.eventIds ?? [] })));
        const hash = digest(part);
        let state = saved.find(p => p.hash === hash);
        if (!state) {
          const { output, requested } = await ask(o, ctx, part, recheck);
          const available = new Set([...part.input.items.flatMap(i => i.sourceRefs),
            ...(part.input.sources ?? []).map(s => s.id), ...requested.filter(r => r.kind === 'source').map(r => r.id)]);
          if (!Array.isArray(output.findings) || output.findings.some(f => !f.judgment?.trim() ||
              !Array.isArray(f.itemIds) || !Array.isArray(f.sourceRefs) ||
              f.itemIds.some(id => !part.input.items.some(i => i.id === id)) ||
              f.sourceRefs.some(id => !available.has(id)))) bad('invalid-findings');
          state = { hash, findings: output.findings.map(f => pick(f,['judgment','itemIds','sourceRefs'])), requested };
        }
        for (const r of state.requested) resolveRead(o, r);
        priorReads.push(...state.requested);
        ctx.checkpoint.parts.push(state);
        await o.saveCheckpoint?.(structuredClone(ctx.checkpoint));
      }
      ctx.pending = [{ stage: 'synthesis', items: rows.map(identity) }];
      request = synthesis(ctx.checkpoint.parts.flatMap(p => p.findings));
      if (!fits(o, request)) stop('synthesis-capacity');
    }
    const { output, requested } = await ask(o, ctx, request, () => {
      recheck();
      for (const r of priorReads) resolveRead(o,r);
    });
    return report(ctx, validateResult(o, request.input, output, [...priorReads, ...requested]));
  } catch (error) { return report(ctx, null, error); }
}

// With an explicit co-disclosure policy, partition before building a prompt.
// Omit other cohorts' evidence and candidates even from the expansion index.
function cohorts(o) {
  const units = unique(o.matches).map(m => {
    const matches = o.matches.filter(x => same(x,m));
    const item = o.items.find(i => same(i,m));
    if (!item) stop('missing-match', [identity(m)]);
    const ids = projectItem(o,item).sourceRefs;
    for (const { facts } of matches) for (const f of facts) ids.push(f.id,...(f.context ?? []).map(c => c.id));
    return { matches, ids };
  });
  function permitted(batch) {
    const withRefs = [...new Set(batch.flatMap(u => u.ids))].map(id => ({id,version:1}));
    const ok = (kind,row) => authorize(o.repo,o.scope,{op:'combine',kind,...identity(row),withRefs}).ok;
    return batch.every(u => ok('candidate',u.matches[0])) && withRefs.every(s => ok('source',s));
  }
  if (permitted(units)) return [o];
  const groups = [];
  for (const unit of units) {
    if (!permitted([unit])) stop('joint-access-denied',unit.matches.map(identity));
    const target = groups.find(g => permitted([...g,unit]));
    if (target) target.push(unit);
    else groups.push([unit]);
  }
  return groups.map(group => {
    const matches = group.flatMap(u => u.matches);
    const ids = new Set(group.flatMap(u => u.ids));
    const scope = { ...o.scope, sources:o.scope.sources.filter(s => ids.has(s.id)), candidates:matches.map(identity) };
    return { ...o, scope, matches };
  });
}

export async function runResearch(options) {
  if (options.mode !== 'time' || !options.scope.allow) return researchBatch(options);
  const ctx = context(options);
  try {
    const batches = cohorts(setup(options));
    if (batches.length === 1) return researchBatch(batches[0]);
    const groups = [];
    ctx.checkpoint = { cohorts:[] };
    for (const [index,batch] of batches.entries()) {
      const result = await researchBatch({ ...batch, checkpoint:options.checkpoint?.cohorts?.[index],
        saveCheckpoint:async state => {
          ctx.checkpoint.cohorts[index] = state;
          await options.saveCheckpoint?.(structuredClone(ctx.checkpoint));
        } });
      ctx.calls.push(...result.calls);
      ctx.expanded.push(...result.expanded);
      ctx.reads.push(...result.reads);
      if (!result.complete) stop(result.reason,result.unread,result.status);
      groups.push(...result.result.groups);
    }
    return report(ctx,{groups});
  } catch (error) { return report(ctx,null,error); }
}
