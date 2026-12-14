import { canonicalJson, digest, fail } from './contracts.mjs';
import { isScopePromotionCandidate, ItemService } from './items.mjs';
import { relatedGoals } from './signal-reflection.mjs';
import { INDUCTION_PROTOCOL } from './induction-prompt.mjs';
import { applyModels, liveBasis, modelWindow } from './modeling.mjs';

export const INDUCTION_BUDGET_CHARS = 6000;
const departureReasons = ['node_complete', 'node_leave'];
const terminal = new Set(['committed', 'failed', 'invalid_output', 'stale', 'cancelled']);
const versionKey = (id, version) => digest(['item_version', id, version]);
const unique = values => [...new Map(values.map(value => [canonicalJson(value), value])).values()];

export function lowestCommonGoal(repo, nodeIds) {
  const paths = nodeIds.map(id => repo.ancestors(id).map(node => node.id));
  const id = paths[0]?.findLast((candidate, index) => paths.every(path => path[index] === candidate));
  if (!id) fail('INDUCTION_SCOPE', 'Source goals have no common ancestor');
  return id;
}

export function budgetInduction(layers, earlierChars) {
  const chars = layers.reduce((size, layer) => size + layer.chars, 0);
  if (chars <= INDUCTION_BUDGET_CHARS || earlierChars != null && chars * 5 < earlierChars * 6) return null;
  const busiest = layers.reduce((winner, layer) => winner.chars >= layer.chars ? winner : layer);
  return { nodeId: busiest.nodeId, chars };
}

export class InductionService {
  constructor({ repository, contextBuilder, jobs, modelConfig, learning, experience = learning.experience }) {
    Object.assign(this, { repo: repository, builder: contextBuilder, jobs, config: modelConfig, learning, experience });
    this.resolveSource = contextBuilder.resolveSource;
  }

  active(nodeId) {
    return this.repo.list('tree_jobs', job => job.role === 'consolidation' && job.input?.outputProtocol === INDUCTION_PROTOCOL && !terminal.has(job.status) &&
      (job.nodeIds[0] === nodeId || job.trigger.pathNodeId === nodeId)).length > 0;
  }

  plan(node, departure = null) {
    const turnId = node.learnedThroughTurnId;
    if (!turnId || this.active(node.id)) return null;
    const exit = departure && (node.inductionExit?.turnId !== turnId || node.inductionExit.reason !== departure) ? departure : null;
    const followUp = node.modelCursor?.offset != null || node.modelReviews?.length;
    if (!exit && !followUp && node.inductionThroughTurnId === turnId) return null;

    const path = this.repo.ancestors(node.id).map(row => row.id), pathKey = digest(path);
    const layers = this.builder.itemBodyCounts(path);
    const pathChars = layers.reduce((size, layer) => size + layer.chars, 0);
    const budget = budgetInduction(layers, node.inductionBudget?.[pathKey]);
    if (followUp) return { nodeId: node.modelCursor?.layer ?? node.id, pathNodeId: node.id, turnId,
      reason: node.modelCursor?.reason ?? exit ?? 'review', pathKey, pathChars };
    if (!exit && !budget) return null;
    return { nodeId: exit ? node.id : budget.nodeId, pathNodeId: node.id, turnId, reason: exit ?? 'budget', pathKey, pathChars };
  }

  methodEvidence(item, version, revisions) {
    const method = this.repo.get('tree_methods', digest(['method', item.id, version]));
    const hooks = method.hooks.map(ref => {
      const hook = this.repo.get('tree_hooks', digest(['hook_version', ref.id, ref.version]));
      revisions['tree_hooks:' + hook.id] = hook.revision;
      const { moment, conditions, action, message, enabled, manuallyDisabled = false } = hook;
      return { moment, conditions, action, message, enabled, manuallyDisabled };
    });
    return { servesItemId: method.servesItemId ?? null, extra: method.extra ?? null, hooks, scripts: method.scripts };
  }

  enqueue({ nodeId, pathNodeId, turnId, reason, pathKey, pathChars }) {
    if (this.active(nodeId) || this.active(pathNodeId)) return null;
    const triggerNode = this.builder.node(pathNodeId);
    const key = digest(['induction', pathNodeId, turnId, reason, triggerNode.modelCursor ?? null, triggerNode.modelReviews ?? []]);
    const old = this.repo.get('tree_jobs', digest(['model_job', 'consolidation', key]));
    if (old && (old.status !== 'stale' || old.submittedAt || old.invocationIds.length)) return old;
    const path = this.repo.ancestors(nodeId), nodes = relatedGoals(this.repo, path), ids = nodes.map(node => node.id);
    const records = this.learning.catalog(ids).filter(item => item.kind === 'understanding' || item.kind === 'method' && !item.subsumed);
    const turn = this.repo.get('tree_turns', turnId);
    if (turn?.status !== 'settled' || !turn.nodeIds.includes(pathNodeId)) fail('JOB_STALE', 'Induction requires this goal’s learned turn');
    const understandings = [], methods = [], refs = [], revisions = { ['tree_turns:' + turnId]: turn.revision };
    const parentId = departureReasons.includes(reason) && nodeId === pathNodeId ? path.at(-2)?.id : null;
    const itemIds = [];
    for (const item of records) {
      const row = this.repo.get('tree_items', item.id), version = this.repo.get('tree_item_versions', versionKey(item.id, item.version));
      revisions['tree_items:' + item.id] = row.revision;
      refs.push(...version.sourceRefs);
      if (parentId && !version.model && isScopePromotionCandidate(row, version, nodeId)) itemIds.push(item.id);
      if (item.kind === 'understanding') {
        const chars = [...version.content];
        understandings.push({ ...item, content: chars.slice(0, 600).join(''), truncated: chars.length > 600,
          ...(version.model ? { model: version.model, suspended: !liveBasis(this.repo, version.model) } : {}),
          source: version.sourceKind, sourceRefs: version.sourceRefs });
      } else {
        const implementation = this.methodEvidence(row, version.version, revisions);
        methods.push({ ...item, sourceRefs: version.sourceRefs, implementation });
      }
    }
    const scope = { nodeIds: [nodeId], ancestorPaths: [path.map(node => node.id)], treeRevision: this.repo.meta().treeRevision };
    const window = modelWindow(this, pathNodeId, turnId, understandings, revisions, refs);
    const input = { role: 'consolidation', outputProtocol: INDUCTION_PROTOCOL, scope, nodes, understandings, methods, ...window, sources: unique(refs).map(ref => ({ ref })),
      knownItems: records.map(({ id, version, kind, nodeId }) => ({ id, version, kind, nodeId })),
      allowedIds: { nodeIds: ids, subjectIds: records.map(item => item.id), fileIds: [] }, changeReceipts: [],
      induction: { pathNodeId, turnId, reason, pathKey, pathChars },
      ...(parentId ? { scopeCheck: { nodeId, parentId, itemIds } } : {}) };
    return this.jobs.enqueue({ role: 'consolidation', key, nodeIds: [nodeId], input, revisionSet: revisions,
      config: this.config('consolidation', { turnId, nodeIds: [nodeId] }),
      trigger: { kind: 'induction', reason, pathNodeId, producerRole: 'program', modelSourceTurnId: turnId } });
  }

  applyResult(output, { job, requestId }) {
    this.jobs.assertCurrent(job);
    const { induction } = job.input, [nodeId] = job.nodeIds;
    const actor = { kind: 'model', id: job.id, role: 'consolidation' };
    const service = new ItemService({ repository: this.repo, resolveSource: this.resolveSource,
      context: () => ({ actor, nodeIds: job.input.allowedIds.nodeIds, scopePromotionJob: job.id }) });
    const allowed = new Map([...job.input.understandings, ...job.input.methods].map(row => [row.id, row]));
    // Frozen revisions bind the original node. A preceding merge in this
    // transaction may have moved the survivor to its common goal.
    const current = id => {
      const snapshot = allowed.get(id), item = this.repo.get('tree_items', id);
      if (!snapshot || !item || snapshot.subsumed || item.lifecycle !== 'active' || item.stale || item.activeVersion !== snapshot.version)
        fail('INDUCTION_ITEM', 'Induction requires an exact active item version from its frozen catalog');
      return { item, snapshot };
    };
    const subsume = (source, target, subrequest, refs) => {
      if (source.userProtected) fail('USER_PROTECTED', 'An induction cannot subsume a protected source');
      const saved = this.repo.get('tree_items', source.id);
      service.subsume({ requestId: subrequest,
        expected: { ['tree_items:' + source.id]: saved.revision, ['tree_items:' + target.id]: this.repo.get('tree_items', target.id).revision },
        input: { itemId: source.id, version: source.activeVersion, subsumedBy: target.id, sourceRefs: refs } });
    };
    return this.repo.command('applyInduction', { requestId, expected: job.inputRevisionSet,
      input: { jobId: job.id, nodeId, sourceRefs: job.input.sources.map(row => row.ref) } }, actor, () => {
      const merges = [], principles = [], scope = [], rejected = [], placed = new Set();
      // An omitted judgment is ineligible for this run, even if its merge fails.
      const inducible = new Set(output.judgments.filter(row => row.inducible).map(row => row.itemId));
      const mergedRefs = new Map();
      const refs = original => mergedRefs.get(original.item.id) ?? original.snapshot.sourceRefs;
      const record = (partition, index, error, detail = {}) => {
        if (!(error instanceof Error) || typeof error.code !== 'string') throw error;
        rejected.push({ partition, index, code: error.code, message: error.message, ...detail });
      };
      const models = applyModels({ repo: this.repo, service, job, rows: output.models ?? [], current, record, placed });
      const reserved = new Set([...placed, ...job.input.understandings.filter(row => row.model).map(row => row.id)]);
      for (const id of reserved) inducible.delete(id);
      for (const [index, row] of output.merges.entries()) {
        const { keepId, mergeIds, reason } = row;
        try {
          const { result, sourceRefs } = this.repo.transaction(() => {
            if ([keepId, ...mergeIds].some(id => reserved.has(id))) fail('INDUCTION_MERGE', 'Keep inference evidence separate');
            if (!mergeIds.length || new Set(mergeIds).size !== mergeIds.length || mergeIds.includes(keepId))
              fail('INDUCTION_MERGE', 'Merge requires distinct original items');
            const keep = current(keepId), duplicates = mergeIds.map(current);
            if (keep.snapshot.truncated || duplicates.some(source => source.snapshot.truncated ||
                source.item.kind !== keep.item.kind || (source.item.kind === 'method' &&
                  canonicalJson(source.snapshot.implementation) !== canonicalJson(keep.snapshot.implementation))))
              fail('INDUCTION_MERGE', 'Cannot merge excerpts, different item kinds or differing method components');
            const originals = [keep, ...duplicates];
            const target = lowestCommonGoal(this.repo, originals.map(row => row.item.nodeId));
            const sourceRefs = unique(originals.flatMap(refs));
            for (const [i, source] of duplicates.entries()) {
              service.mergeDuplicate({ requestId: digest([requestId, 'merge', index, i]),
                expected: { ['tree_items:' + source.item.id]: source.item.revision,
                  ['tree_items:' + keepId]: this.repo.get('tree_items', keepId).revision },
                input: { itemId: source.item.id, version: source.item.activeVersion, keepId, nodeId: target, sourceRefs } });
            }
            return { result: { keepId, mergeIds, nodeId: target, reason }, sourceRefs };
          });
          merges.push(result);
          for (const id of [keepId, ...mergeIds]) placed.add(id);
          mergedRefs.set(keepId, sourceRefs);
          // Preserve concrete arrangements when any merged source lacks a positive judgment.
          if (mergeIds.some(id => !inducible.has(id))) inducible.delete(keepId);
        } catch (error) { record('merges', index, error); }
      }
      for (const [index, row] of output.principles.entries()) {
        try {
          const result = this.repo.transaction(() => {
            const ids = row.sourceIds;
            if (ids.length < 2 || new Set(ids).size !== ids.length ||
                ids.some(id => !inducible.has(id)))
              fail('INDUCTION_SOURCES', 'A principle requires at least two distinct inducible understandings');
            const originals = ids.map(current);
            const consumed = originals.filter(row => !row.item.userProtected);
            if (!consumed.length) fail('USER_PROTECTED', 'None of the originals can be subsumed');
            const target = lowestCommonGoal(this.repo, originals.map(row => row.item.nodeId));
            if (!job.input.allowedIds.nodeIds.includes(target)) fail('OUT_OF_SCOPE', 'Common goal is outside the candidate range');
            const sourceRefs = unique(originals.flatMap(refs));
            const proposed = service.commitProposal({ requestId: digest([requestId, 'induction', index]), expected: {},
              input: { nodeId: target, understandings: [{ content: row.content, source: 'assistant_inferred', sourceRefs }] } }).result.understandings;
            if (proposed.status !== 'applied') fail(proposed.code, proposed.reason);
            const item = this.repo.get('tree_items', proposed.itemIds[0]);
            const sourceItemVersions = originals.map(({ item }) => ({ itemId: item.id, version: item.activeVersion }));
            const evidence = { sourceItemVersions, reason: row.reason, subsumedItemIds: consumed.map(({ item }) => item.id) };
            this.repo.save('tree_items', { ...item, producerRole: 'consolidation', producerJobId: job.id, induction: evidence }, item.revision);
            for (const original of consumed)
              subsume(original.item, item, digest([requestId, 'subsumed', index, original.item.id]), refs(original));
            return { itemId: item.id, nodeId: target, ...evidence };
          });
          principles.push(result);
          for (const id of row.sourceIds) placed.add(id);
        } catch (error) { record('principles', index, error); }
      }
      const check = job.input.scopeCheck;
      const pending = new Set(check?.itemIds.filter(id => !placed.has(id)) ?? []);
      const judgmentCounts = new Map();
      for (const { itemId } of output.scope) judgmentCounts.set(itemId, (judgmentCounts.get(itemId) ?? 0) + 1);
      for (const [index, row] of output.scope.entries()) {
        const { itemId, promote, content, reason } = row;
        if (placed.has(itemId)) continue;
        try {
          if (!pending.has(itemId) || judgmentCounts.get(itemId) !== 1 || !reason.trim())
            fail('INDUCTION_SCOPE_ITEM', 'Scope decisions require one nonempty reason for each eligible item');
          const { item, snapshot } = current(itemId);
          const version = service.version(itemId, item.activeVersion);
          if (!isScopePromotionCandidate(item, version, check.nodeId))
            fail('INDUCTION_SCOPE_ITEM', 'Item is not eligible for scope promotion');
          if ((content !== null && (!promote || item.kind !== 'understanding')) || (promote && snapshot.truncated))
            fail('INDUCTION_SCOPE_REWRITE', 'Only a complete understanding being promoted can be rewritten; excerpts cannot be promoted');
          if (promote) {
            service.review({ requestId: digest([requestId, 'scope', itemId]),
              expected: { ['tree_items:' + itemId]: item.revision },
              input: { itemId, version: item.activeVersion, operation: 'promote', toNodeId: check.parentId,
                sourceRefs: version.sourceRefs, reason, windowId: job.id, exposureId: null, opportunityRefs: [],
                ...(content !== null ? { replacement: content } : {}) } });
          }
          scope.push({ ...row, nodeId: promote ? check.parentId : check.nodeId });
          pending.delete(itemId);
        } catch (error) { record('scope', index, error, { jobId: job.id, itemId }); }
      }
      for (const itemId of pending) if (!judgmentCounts.has(itemId))
        rejected.push({ partition: 'scope', jobId: job.id, itemId,
          code: 'INDUCTION_SCOPE_MISSING', message: 'Eligible item has no scope decision; left in place' });
      const node = this.builder.node(induction.pathNodeId);
      const { next, previous, requests } = job.input.modelBatch;
      if (canonicalJson(node.modelCursor ?? null) !== canonicalJson(previous)) fail('JOB_STALE', 'Modeling progress changed');
      const remaining = (node.modelReviews ?? []).filter(r => !requests.some(done => digest(done) === digest(r)));
      const progress = { modelCursor: next.offset === null ? next : { ...next, reason: induction.reason, layer: nodeId }, modelReviews: remaining };
      if (next.offset !== null) {
        this.repo.save('tree_nodes', { ...node, ...progress }, node.revision);
        return { merges, judgments: output.judgments, principles, models, scope, rejected, pathNodeId: node.id, pathChars: induction.pathChars, more: true };
      }
      this.repo.save('tree_nodes', { ...node, ...progress, inductionThroughTurnId: induction.turnId,
        ...(induction.pathChars > INDUCTION_BUDGET_CHARS ? { inductionBudget: { ...node.inductionBudget, [induction.pathKey]: induction.pathChars } } : {}),
        ...(departureReasons.includes(induction.reason) ? { inductionExit: { turnId: induction.turnId, reason: induction.reason } } : {}) }, node.revision);
      return { merges, judgments: output.judgments, principles, models, scope, rejected, pathNodeId: node.id, pathChars: induction.pathChars };
    }).result;
  }
}
