import { canonicalJson, digest, fail } from './contracts.mjs';

const unique = rows => [...new Map(rows.map(row => [canonicalJson(row), row])).values()];
const assertion = (ok, message) => { if (!ok) fail('MODEL_EVIDENCE', message); };
const versionKey = (id, version) => digest(['item_version', id, version]);

// A withdrawn inference must not survive through another inference. Source
// versions are immutable; check the live head at use time, including UI edits.
export function liveBasis(repo, model, seen = new Set()) {
  for (const { itemId, version } of model?.basis ?? []) {
    const item = repo.get('tree_items', itemId);
    if (!item || item.activeVersion !== version || item.stale || !['active', 'subsumed'].includes(item.lifecycle)) return false;
    if (seen.has(itemId)) continue;
    seen.add(itemId);
    const prior = repo.get('tree_item_versions', versionKey(itemId, version));
    if (!prior || !liveBasis(repo, prior.model, seen) || !liveBasis(repo, prior.cognitionBasis, seen)) return false;
  }
  return true;
}

// Freeze visible snippets and their private reference bindings separately.
// Cursor points to the next unread source, not the latest scheduled turn.
export function modelWindow({ repo, experience, resolveSource }, pathNodeId, turnId, catalog, revisions, refs) {
  const path = repo.ancestors(pathNodeId), node = path.at(-1);
  const evidence = [], bindings = [], ids = new Set();
  let budget = 12000;
  function add(source, type, limit = 2400) {
    if (!source?.ref || !source.text || !(source.role === 'user' && source.origin === 'user' ||
        source.role === 'assistant' && source.origin === 'model' || source.role === 'tool')) return true;
    const id = digest(source.ref);
    if (ids.has(id)) return true;
    const text = source.text.slice(0, limit);
    if (text.length + 160 > budget || evidence.length >= 40) return false;
    budget -= text.length + 160;
    ids.add(id);
    evidence.push({ id, type, role: source.role, text, truncated: text.length < source.text.length });
    refs.push(source.ref);
    bindings.push({ id, ref: source.ref });
    return true;
  }
  const requests = (node.modelReviews ?? []).slice(0, 4);
  const relevant = requests.filter(r => catalog.some(c => c.id === r.itemId && c.version === r.version && c.model && !c.subsumed));
  for (const review of relevant) {
    for (const ref of review.refs.slice(0, 2)) add(resolveSource(ref), 'feedback', 600);
  }
  const turns = experience.turns(pathNodeId, { includeInterrupted: false });
  const end = turns.findIndex(t => t.id === turnId);
  assertion(end >= 0, 'Missing learned turn');
  const cursor = node.modelCursor;
  const previous = turns.findIndex(t => t.id === (cursor?.turnId ?? node.inductionThroughTurnId));
  const start = previous < 0 ? 0 : previous + (cursor?.offset != null ? 0 : 1);
  let next = { turnId, offset: null };
  if (start > 0 && start <= end) {
    const prior = turns[start - 1];
    const answer = experience.material(prior).sources.findLast(s => s.role === 'assistant');
    if (answer) { add(answer, 'context', 1000); revisions['tree_turns:' + prior.id] = prior.revision; }
  }
  batch: for (let i = start; i <= end; i++) {
    const turn = turns[i];
    revisions['tree_turns:' + turn.id] = turn.revision;
    const originals = turn.experienceRefs ?? turn.sourceRefs;
    for (let index = i === previous ? cursor?.offset ?? 0 : 0; index < originals.length; index++) {
      if (!add(resolveSource(originals[index]), 'new')) {
        next = { turnId: turn.id, offset: index };
        break batch;
      }
    }
  }
  for (const entry of catalog.filter(row => row.model || row.nodeId === pathNodeId)) {
    if (budget < 300) break;
    for (const ref of entry.sourceRefs.slice(-2)) add(resolveSource(ref), 'basis', 800);
  }
  const questions = [];
  for (const n of path.toReversed()) {
    revisions['tree_nodes:' + n.id] = n.revision;
    for (const q of (n.modelQuestions ?? []).toReversed()) {
      if (questions.length >= 12 || !q.refs.every(ref => resolveSource(ref))) continue;
      refs.push(...q.refs);
      const { subject, question, distinguish, kind } = q;
      questions.push({ nodeId: n.id, subject, question, distinguish, kind });
    }
  }
  return { modeling: { path: path.map(n => n.id), questions, evidence, reviewIds: relevant.map(r => r.itemId) },
    modelBatch: { bindings, next, previous: cursor ?? null, requests } };
}

export function applyModels({ repo, service, job, rows, current, record, placed }) {
  const { modeling, modelBatch } = job.input;
  const results = [], touched = new Set();
  for (const [index, row] of rows.entries()) {
    try {
      const result = repo.transaction(() => {
        const { action, targetId, targetVersion, subject, kind, content, question, distinguish, reason, scopeReason, nodeId } = row;
        if (!modeling.path.includes(nodeId)) fail('OUT_OF_SCOPE', 'Inference outside the triggering path');
        const update = ['revise', 'withdraw', 'changed'].includes(action);
        assertion(update ? targetId && targetVersion : targetId === null && targetVersion === null, 'Invalid target');
        assertion(!targetId || !touched.has(targetId), 'Duplicate review');
        assertion(['create', 'revise'].includes(action) ? content?.trim() : content === null, 'Invalid inference body');
        assertion(subject.trim() && reason.trim() && scopeReason.trim() && (question === null && distinguish === null ||
          question?.trim() && distinguish?.trim()), 'Explain scope, evidence and discriminating opportunity');
        const sources = [...new Set(row.itemIds)].map(current);
        assertion(sources.every(({ item, snapshot }) => item.id !== targetId && item.kind === 'understanding' && !snapshot.truncated &&
          !snapshot.suspended && liveBasis(repo, snapshot.model) && !snapshot.model?.basis.some(b => b.itemId === targetId)), 'Invalid or circular basis');
        const fresh = modeling.evidence.filter(e => !e.truncated && ['new', 'feedback'].includes(e.type));
        const direct = fresh.some(e => row.evidenceIds.includes(e.id) && (e.role === 'user' || kind === 'outcome' && e.role === 'tool'));
        const local = sources.some(s => s.item.nodeId === modeling.path.at(-1) && !s.snapshot.model);
        assertion(direct || local, 'Requires a local understanding or a new observation, not sibling evidence alone');
        const raw = [...new Set(row.evidenceIds)].map(id => {
          const binding = modelBatch.bindings.find(b => b.id === id);
          assertion(binding && modeling.evidence.some(e => e.id === id && !e.truncated), 'Unknown or truncated evidence');
          return binding.ref;
        });
        const refs = unique([...raw, ...sources.flatMap(s => s.snapshot.sourceRefs)]);
        assertion(refs.length, 'Missing evidence');
        const originals = service.refs(refs);
        const observations = originals.map(ref => service.resolveSource(ref));
        assertion(observations.some(s => s.role === 'user' && s.origin === 'user' || kind === 'outcome' && s.role === 'tool'), 'Assistant text alone is not evidence');
        const node = repo.get('tree_nodes', nodeId);
        const same = q => q.subject === subject && q.kind === kind;
        const questions = node.modelQuestions ?? [];
        if (action === 'question' || action === 'close') {
          assertion(action === 'question' ? question : questions.some(same), 'Missing open question');
          const retained = questions.filter(q => !same(q));
          if (action === 'question') retained.push({ subject, kind, question, distinguish, refs });
          repo.save('tree_nodes', { ...node, modelQuestions: retained.slice(-12) }, node.revision);
          return { action, nodeId };
        }
        const basis = sources.map(({ item }) => ({ itemId: item.id, version: item.activeVersion }));
        const model = { subject, kind, question, distinguish, reason, scopeReason, basis };
        const target = update ? current(targetId) : null;
        if (target) {
          const { item, snapshot } = target;
          assertion(item.activeVersion === targetVersion && item.nodeId === nodeId && !item.userProtected && snapshot.model && same(snapshot.model), 'Invalid review target');
          assertion(refs.some(ref => !snapshot.sourceRefs.some(old => canonicalJson(old) === canonicalJson(ref))) || snapshot.suspended, 'Review needs new evidence');
        } else {
          assertion(!repo.listByNodeIds('tree_items', [nodeId], item => item.lifecycle === 'active' && item.kind === 'understanding')
            .some(item => { const old = service.version(item.id, item.activeVersion); return old.model && same(old.model); }), 'Review the existing inference');
        }
        const itemId = service.writeInference({ jobId: job.id, nodeId, target: target?.item, action, content, model, refs });
        return { action, itemId, nodeId };
      });
      results.push(result);
      if (result.itemId) touched.add(result.itemId);
      for (const id of row.itemIds) placed.add(id);
    } catch (error) { record('models', index, error); }
  }
  return results;
}
