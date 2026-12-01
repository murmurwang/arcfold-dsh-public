import { array, canonicalJson, count, digest, fail, shape, text } from './contracts.mjs';
import { ItemService } from './items.mjs';
import { relatedGoals } from './signal-reflection.mjs';
import { INDUCTION_PROTOCOL } from './induction-prompt.mjs';

export const INDUCTION_BUDGET_CHARS = 6000;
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
  constructor({ repository, contextBuilder, jobs, modelConfig, learning }) {
    Object.assign(this, { repo: repository, builder: contextBuilder, jobs, config: modelConfig, learning });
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
    if (!exit && node.inductionThroughTurnId === turnId) return null;

    const path = this.repo.ancestors(node.id).map(row => row.id), pathKey = digest(path);
    const layers = this.builder.itemBodyCounts(path);
    const pathChars = layers.reduce((size, layer) => size + layer.chars, 0);
    const budget = budgetInduction(layers, node.inductionBudget?.[pathKey]);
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
    return { servesItemId: method.servesItemId ?? null, extraKind: method.extra?.kind ?? null, hooks, scripts: method.scripts };
  }

  enqueue({ nodeId, pathNodeId, turnId, reason, pathKey, pathChars }) {
    if (this.active(nodeId) || this.active(pathNodeId)) return null;
    const key = digest(['induction', pathNodeId, turnId, reason]), old = this.repo.get('tree_jobs', digest(['model_job', 'consolidation', key]));
    if (old && (old.status !== 'stale' || old.submittedAt || old.invocationIds.length)) return old;
    const path = this.repo.ancestors(nodeId), nodes = relatedGoals(this.repo, path), ids = nodes.map(node => node.id);
    const records = this.learning.catalog(ids).filter(item => item.kind === 'understanding' || item.kind === 'method' && item.nodeId === nodeId && !item.subsumed);
    const turn = this.repo.get('tree_turns', turnId);
    if (turn?.status !== 'settled' || !turn.nodeIds.includes(pathNodeId)) fail('JOB_STALE', 'Induction requires this goal’s learned turn');
    const understandings = [], methods = [], refs = [], revisions = { ['tree_turns:' + turnId]: turn.revision };
    for (const item of records) {
      const row = this.repo.get('tree_items', item.id), version = this.repo.get('tree_item_versions', versionKey(item.id, item.version));
      revisions['tree_items:' + item.id] = row.revision;
      refs.push(...version.sourceRefs);
      if (item.kind === 'understanding') {
        const chars = [...version.content];
        understandings.push({ ...item, content: chars.slice(0, 600).join(''), truncated: chars.length > 600,
          source: version.sourceKind, sourceRefs: version.sourceRefs });
      } else {
        const implementation = this.methodEvidence(row, version.version, revisions);
        methods.push({ ...item, sourceRefs: version.sourceRefs, implementation });
      }
    }
    const scope = { nodeIds: [nodeId], ancestorPaths: [path.map(node => node.id)], treeRevision: this.repo.meta().treeRevision };
    const input = { role: 'consolidation', outputProtocol: INDUCTION_PROTOCOL, scope, nodes, understandings, methods, sources: unique(refs).map(ref => ({ ref })),
      knownItems: records.map(({ id, version, kind, nodeId }) => ({ id, version, kind, nodeId })),
      allowedIds: { nodeIds: ids, subjectIds: records.map(item => item.id), fileIds: [] }, changeReceipts: [],
      induction: { pathNodeId, turnId, reason, pathKey, pathChars } };
    return this.jobs.enqueue({ role: 'consolidation', key, nodeIds: [nodeId], input, revisionSet: revisions,
      config: this.config('consolidation', { turnId, nodeIds: [nodeId] }),
      trigger: { kind: 'induction', reason, pathNodeId, producerRole: 'program', modelSourceTurnId: turnId } });
  }

  applyResult(output, { job, requestId }) {
    this.jobs.assertCurrent(job);
    const { induction } = job.input, [nodeId] = job.nodeIds;
    const actor = { kind: 'model', id: job.id, role: 'consolidation' };
    const service = new ItemService({ repository: this.repo, resolveSource: this.resolveSource,
      context: () => ({ actor, nodeIds: job.input.allowedIds.nodeIds }) });
    const allowed = new Map([...job.input.understandings, ...job.input.methods].map(row => [row.id, row]));
    const current = id => {
      const snapshot = allowed.get(id), item = this.repo.get('tree_items', id);
      if (!snapshot || !item || snapshot.subsumed || item.lifecycle !== 'active' || item.stale || item.activeVersion !== snapshot.version || item.nodeId !== snapshot.nodeId)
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
      const merges = [], inductions = [], rejected = [];
      for (const [index, row] of output.fidelity.entries()) {
        if (!Number.isSafeInteger(row?.induction) || row.induction < 0 || row.induction >= output.inductions.length)
          rejected.push({ partition: 'fidelity', index, code: 'INDUCTION_FIDELITY', message: 'Fidelity must name an existing group' });
      }
      const record = (partition, index, error) => {
        if (!(error instanceof Error) || typeof error.code !== 'string') throw error;
        rejected.push({ partition, index, code: error.code, message: error.message });
      };
      for (const [index, row] of output.merges.entries()) {
        try {
          const result = this.repo.transaction(() => {
            shape(row, ['keepId', 'mergeIds', 'reason']); text(row.reason, 'reason');
            const keep = current(row.keepId), mergeIds = array(row.mergeIds, 'mergeIds', 20);
            if (!mergeIds.length || new Set(mergeIds).size !== mergeIds.length || mergeIds.includes(row.keepId)) fail('INDUCTION_MERGE', 'Merge requires distinct original items');
            for (const [i, id] of mergeIds.entries()) {
              const source = current(id);
              if (source.item.nodeId !== keep.item.nodeId || source.item.kind !== keep.item.kind)
                fail('INDUCTION_MERGE', 'Only items of the same kind and goal can be merged');
              if (source.snapshot.truncated || keep.snapshot.truncated ||
                  source.item.kind === 'method' && canonicalJson(source.snapshot.implementation) !== canonicalJson(keep.snapshot.implementation))
                fail('INDUCTION_MERGE', 'Cannot merge excerpts or methods with different execution or item links');
              subsume(source.item, keep.item, digest([requestId, 'merge', index, i]), unique([...source.snapshot.sourceRefs, ...keep.snapshot.sourceRefs]));
            }
            return { keepId: keep.item.id, mergeIds, reason: row.reason };
          });
          merges.push(result);
        } catch (error) { record('merges', index, error); }
      }
      for (const [index, row] of output.inductions.entries()) {
        try {
          shape(row, ['sourceIds', 'content', 'exceptions', 'reason', 'added']);
          const added = text(row.added, 'added', 2000, true);
          if (added) {
            rejected.push({ partition: 'inductions', index, code: 'INDUCTION_ADDED',
              message: 'Induced understanding adds an unsupported claim', added });
            continue;
          }
          const result = this.repo.transaction(() => {
            text(row.reason, 'reason');
            const ids = array(row.sourceIds, 'sourceIds', 50);
            if (new Set(ids).size !== ids.length || ids.length < 2) fail('INDUCTION_SOURCES', 'Induction requires at least two distinct source understandings');
            const originals = ids.map(current);
            if (originals.some(row => row.item.kind !== 'understanding' || row.snapshot.truncated))
              fail('INDUCTION_SOURCES', 'Induction must fully read each source understanding');
            const fidelity = output.fidelity.filter(check => check?.induction === index);
            for (const check of fidelity) {
              shape(check, ['induction', 'sourceId', 'covered', 'missing']);
              if (typeof check.covered !== 'boolean' || !ids.includes(check.sourceId)) fail('INDUCTION_FIDELITY', 'Fidelity must name an original source exactly once');
              text(check.missing, 'missing', 2000, check.covered);
            }
            if (fidelity.length !== ids.length || new Set(fidelity.map(check => check.sourceId)).size !== ids.length)
              fail('INDUCTION_FIDELITY', 'Every original source needs one faithful reading');
            const covered = new Set(fidelity.filter(check => check.covered).map(check => check.sourceId));
            if (covered.size < 2) fail('INDUCTION_FIDELITY', 'At least two original items must be covered');
            const consumed = originals.filter(row => covered.has(row.item.id) && !row.item.userProtected);
            if (!consumed.length) fail('USER_PROTECTED', 'None of the covered originals can be subsumed');
            const target = lowestCommonGoal(this.repo, originals.map(row => row.item.nodeId));
            if (!job.input.allowedIds.nodeIds.includes(target)) fail('OUT_OF_SCOPE', 'Common goal is outside the candidate range');
            const sourceRefs = unique(originals.flatMap(row => row.snapshot.sourceRefs));
            const body = text(row.content, 'content', 600) + (text(row.exceptions, 'exceptions', 600, true).trim() ? ' 例外：' + row.exceptions : '');
            if (count(body) > 600) fail('INDUCTION_LENGTH', 'An induced understanding and its exceptions must fit together');
            const proposed = service.commitProposal({ requestId: digest([requestId, 'induction', index]), expected: {},
              input: { nodeId: target, understandings: [{ content: body, source: 'assistant_inferred', sourceRefs }] } }).result.understandings;
            if (proposed.status !== 'applied') fail(proposed.code, proposed.reason);
            const item = this.repo.get('tree_items', proposed.itemIds[0]);
            const sourceItemVersions = originals.map(({ item }) => ({ itemId: item.id, version: item.activeVersion }));
            const evidence = { sourceItemVersions, fidelity, reason: row.reason, subsumedItemIds: consumed.map(({ item }) => item.id) };
            this.repo.save('tree_items', { ...item, producerRole: 'consolidation', producerJobId: job.id, induction: evidence }, item.revision);
            for (const original of consumed)
              subsume(original.item, item, digest([requestId, 'subsumed', index, original.item.id]), original.snapshot.sourceRefs);
            return { itemId: item.id, nodeId: target, ...evidence };
          });
          inductions.push(result);
        } catch (error) { record('inductions', index, error); }
      }
      const node = this.builder.node(induction.pathNodeId);
      this.repo.save('tree_nodes', { ...node, inductionThroughTurnId: induction.turnId,
        ...(induction.pathChars > INDUCTION_BUDGET_CHARS ? { inductionBudget: { ...node.inductionBudget, [induction.pathKey]: induction.pathChars } } : {}),
        ...(['node_complete', 'node_leave'].includes(induction.reason) ? { inductionExit: { turnId: induction.turnId, reason: induction.reason } } : {}) }, node.revision);
      return { merges, inductions, rejected, pathNodeId: node.id, pathChars: induction.pathChars };
    }).result;
  }
}
