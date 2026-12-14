import { MEASUREMENT_LABELS, MEASUREMENT_SIGNAL_FORMAT } from './measurement-signals.mjs';
import { array, canonicalJson, digest, fail, oneOf, recordedItemReads, shape, text } from './contracts.mjs';
import { ItemService } from './items.mjs';
import { compactLearningSource } from './experience.mjs';
import { linkedMethodInput } from './checkpoint-learning.mjs';
import { freezeSignalSubject, mainTurnExposures } from './signals.mjs';
import { REFLECTION_PROTOCOL } from './reflection-prompt.mjs';

const finished = new Set(['committed', 'failed', 'invalid_output', 'stale', 'cancelled']);
const unique = values => [...new Map(values.map(value => [canonicalJson(value), value])).values()];
const itemVersionKey = (id, version) => digest(['item_version', id, version]);
const order = (a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id);
const groupId = signal => digest([signal.category, signal.subject]);
const learnedLater = '事后已学';
const permissions = {
  write: ['学到'], rewrite: ['学到', '挂对'], move: ['挂对'], harden: ['用上'],
  withdraw: ['学到'], mark_changed: ['学到'], restore: ['带上'],
};

export function reflectionStage({ signal, item, turn, followed }) {
  if (!item) return '学到';
  const visible = turn.visibleItemIds.includes(item.id), read = turn.readItemIds.includes(item.id);
  if (['used_out_of_scope', 'misapplied'].includes(signal.category) && (visible || read)) return '挂对';
  const full = read || turn.fullItemIds.includes(item.id);
  if (full) return followed === true ? '学到' : followed === false ? '用上' : null;
  if (item.subsumed) return '带上';
  if (!turn.pathNodeIds.includes(item.nodeId)) return '挂对';
  return turn.truncatedItemIds.includes(item.id) || !visible ? '带上' : null;
}

export function relatedGoals(repo, path) {
  const root = path.at(-3) ?? path[0], children = new Map(), allowed = new Set(path.map(node => node.id));
  for (const node of repo.list('tree_nodes', node => !node.deleted)) {
    const list = children.get(node.parentId) ?? [];
    list.push(node); children.set(node.parentId, list);
  }
  const goals = new Map(path.map(node => [node.id, node])), queue = [root.id], traversed = new Set(queue);
  for (let i = 0; i < queue.length; i++) for (const child of children.get(queue[i]) ?? []) {
    if (traversed.has(child.id)) continue;
    traversed.add(child.id); queue.push(child.id);
    if (!allowed.has(child.id)) goals.set(child.id, child);
  }
  return [...goals.values()].map(({ id, name, parentId }) => ({ id, name, parentId }));
}

export class SignalReflectionService {
  constructor({ repository, experience, contextBuilder, jobs, modelConfig, learning }) {
    Object.assign(this, { repo: repository, experience, builder: contextBuilder, jobs, config: modelConfig, learning });
    this.resolveSource = contextBuilder.resolveSource;
  }

  active(nodeId) {
    return this.repo.list('tree_jobs', job => job.role === 'verification' && job.nodeIds[0] === nodeId && job.input?.outputProtocol === REFLECTION_PROTOCOL && !finished.has(job.status)).length > 0;
  }

  pending(node) {
    const signals = this.repo.list('tree_signals', row => row.format === MEASUREMENT_SIGNAL_FORMAT &&
      row.nodeId === node.id && row.polarity === 'negative');
    if (signals.length < 2) return [];
    const ordinals = new Map();
    for (const event of this.repo.list('tree_change_events', row => row.commandType === 'recordAssessmentSignals')) {
      for (const [index, entity] of event.entityIds.entries())
        if (entity.startsWith('tree_signals:') && event.beforeVersions[index] === 0) ordinals.set(entity.slice('tree_signals:'.length), event.ordinal);
    }
    return signals.flatMap(row => {
      const after = node.reflectedSignalGroups?.[groupId(row)] ?? { ordinal: 0, id: '' };
      const ordinal = ordinals.get(row.id), turn = this.repo.get('tree_turns', row.turnId);
      if (!ordinal || order({ id: row.id, ordinal }, after) <= 0 || turn?.status !== 'settled' ||
          !turn.nodeIds.includes(node.id) || row.sourceRefs.some(ref => !this.resolveSource(ref)) ||
          row.subject.kind === 'source' && !this.resolveSource(row.subject.ref)) return [];
      return [{ ...row, ordinal, turn }];
    }).sort(order);
  }

  appearances(turn) {
    const exposures = mainTurnExposures(this.repo, turn);
    const visible = [], full = [], truncated = [], read = [], paths = new Set();
    for (const { exposure, invocation } of exposures) {
      const main = this.repo.get('tree_jobs', invocation.jobId);
      const path = exposure.backgroundNodeIds ?? (main?.inputHash === invocation.inputHash ? main.input?.scope?.ancestorPaths?.flat() ?? [] : []);
      path.forEach(id => paths.add(id));
      read.push(...recordedItemReads(exposure));
      const mounted = exposure.visibleItemVersions ?? exposure.itemVersions;
      visible.push(...mounted);
      if (exposure.truncatedItemVersions) {
        const partial = new Set(exposure.truncatedItemVersions.map(row => canonicalJson(row)));
        truncated.push(...mounted.filter(row => partial.has(canonicalJson(row))));
        full.push(...mounted.filter(row => !partial.has(canonicalJson(row))));
      } else for (const { itemId, version } of exposure.methodInstructions ?? []) full.push({ itemId, version });
    }
    return { exposureIds: exposures.map(({ exposure }) => exposure.id), pathNodeIds: [...paths],
      visibleItemVersions: unique(visible), fullItemVersions: unique(full), truncatedItemVersions: unique(truncated), readItemVersions: unique(read) };
  }

  enqueue(nodeId) {
    if (this.active(nodeId)) return null;
    const node = this.builder.node(nodeId), groups = new Map();
    for (const signal of this.pending(node)) {
      const id = groupId(signal), rows = groups.get(id) ?? [];
      if (!rows.some(row => row.turnId === signal.turnId)) rows.push(signal);
      groups.set(id, rows);
    }
    const eligible = [...groups].filter(([, rows]) => rows.length >= 2);
    if (!eligible.length) return null;
    const pending = eligible.flatMap(([, rows]) => rows).sort(order);
    const cursors = Object.fromEntries(eligible.map(([id, rows]) => {
      const { id: signalId, ordinal } = rows.at(-1);
      return [id, { id: signalId, ordinal }];
    }));
    const final = pending.at(-1), through = { id: final.id, ordinal: final.ordinal };
    const key = digest(['signal-reflection', nodeId, cursors]), old = this.repo.get('tree_jobs', digest(['model_job', 'verification', key]));
    if (old && (old.status !== 'stale' || old.submittedAt || old.invocationIds.length)) return old;
    const path = this.repo.ancestors(nodeId), nodes = relatedGoals(this.repo, path), nodeIds = nodes.map(node => node.id);
    const catalog = this.learning.catalog(nodeIds).map(row => {
      const previous = this.repo.get('tree_items', row.id).scopePromotion;
      if (previous?.toNodeId !== row.nodeId) return row;
      const from = this.repo.get('tree_nodes', previous.fromNodeId);
      if (!from || from.deleted || from.parentId !== row.nodeId) return row;
      if (!nodeIds.includes(from.id)) {
        nodes.push({ id: from.id, name: from.name, parentId: from.parentId });
        nodeIds.push(from.id);
      }
      return { ...row, previousScopeNodeId: from.id };
    }), candidateIds = new Set(catalog.map(row => row.id));
    const turnsById = new Map(pending.map(row => [row.turnId, row.turn]));
    const turns = [...turnsById.values()].map(turn => {
      const material = this.experience.material(turn);
      const sources = material.sources.filter(source => source.role === 'user' && source.origin === 'user' ||
        source.role === 'assistant' && source.origin === 'model').map(compactLearningSource);
      return { turnId: turn.id, assignmentRevision: turn.assignmentRevision, sources, ...this.appearances(turn) };
    });
    const sources = unique(turns.flatMap(turn => turn.sources));
    const signals = pending.map(row => {
      const source = sources.find(source => canonicalJson(source.ref) === canonicalJson(row.sourceRefs[0]));
      if (source?.role !== 'user' || source.origin !== 'user') fail('REFLECTION_SOURCE', 'The original signal user source is missing');
      const subject = row.subject.kind === 'source' ? { kind: 'source', quote: row.subject.quote } : row.subject;
      return { id: row.id, category: row.category, label: MEASUREMENT_LABELS[row.category].label,
        assessment: row.assessment, turnId: row.turnId, sourceId: source.id, subject };
    });
    const knownItems = catalog.map(({ id, kind, nodeId, version }) => ({ id, kind, nodeId, version }));
    const existing = this.repo.list('tree_jobs', job => job.role === 'learning' && job.status === 'committed' && job.nodeIds[0] === nodeId &&
      job.input.turns?.some(turn => turnsById.has(turn.turnId))).flatMap(job => job.resultRef?.existing ?? [])
      .filter(row => candidateIds.has(row.itemId)).map(({ itemId, restore }) => ({ itemId, restore }));
    const scope = { nodeIds: [nodeId], ancestorPaths: [path.map(row => row.id)], treeRevision: this.repo.meta().treeRevision };
    const input = { role: 'verification', outputProtocol: REFLECTION_PROTOCOL, scope, sources, turns, signals, nodes, catalog, existing: unique(existing),
      knownItems, allowedIds: { nodeIds, subjectIds: [...candidateIds], fileIds: [] }, changeReceipts: [],
      reflection: { base: node.reflectedThroughSignal ?? null, through, cursors } };
    const revisionSet = Object.fromEntries([
      ...pending.map(signal => ['tree_signals:' + signal.id, signal.revision]),
      ...[...turnsById.values()].map(turn => ['tree_turns:' + turn.id, turn.revision]),
      ...catalog.map(item => ['tree_items:' + item.id, this.repo.get('tree_items', item.id).revision]),
    ]);
    return this.jobs.enqueue({ role: 'verification', key, nodeIds: [nodeId], input, revisionSet,
      config: this.config('verification', { turnId: final.turnId, nodeIds: [nodeId] }),
      trigger: { kind: 'signal_reflection', producerRole: 'program', modelSourceTurnId: final.turnId } });
  }

  attribution(row, { signals, catalog, turns, firstWrites }) {
    shape(row, ['signalId', 'itemId', 'followed', 'reason']);
    text(row.reason, 'reason');
    const signal = signals.get(row.signalId), item = catalog.get(row.itemId);
    if (!signal || row.itemId !== null && !item) fail('REFLECTION_TARGET', 'Attribution refers to an unknown signal or candidate');
    const appearance = turns.get(signal.turnId);
    const ids = field => appearance[field].filter(ref => !item || ref.itemId !== item.id || ref.version === item.version).map(ref => ref.itemId);
    const turn = { ...appearance, visibleItemIds: ids('visibleItemVersions'), readItemIds: ids('readItemVersions'),
      fullItemIds: ids('fullItemVersions'), truncatedItemIds: ids('truncatedItemVersions') };
    const seen = item && [...turn.visibleItemIds, ...turn.readItemIds].includes(item.id);
    if (seen ? typeof row.followed !== 'boolean' : row.followed !== null) fail('REFLECTION_FOLLOWED', 'Followed requires an actually mounted or read version');
    const wasAnotherVersion = item && !seen && [...appearance.visibleItemVersions, ...appearance.readItemVersions].some(ref => ref.itemId === item.id);
    const firstWrite = item && firstWrites.get('tree_item_versions:' + itemVersionKey(item.id, 1));
    const settled = this.repo.get('tree_turns', signal.turnId)?.settlementReceiptId;
    const eventId = settled && this.repo.get('tree_receipts', settled)?.eventIds[0];
    const turnEnd = eventId && this.repo.get('tree_change_events', eventId)?.ordinal;
    const orderKnown = Number.isSafeInteger(firstWrite) && Number.isSafeInteger(turnEnd);
    const afterTurn = orderKnown && firstWrite > turnEnd;
    const hasHistoricalBasis = !item || turn.pathNodeIds.length && (seen || orderKnown);
    const stage = afterTurn ? '学到' : wasAnotherVersion || !hasHistoricalBasis ? null : reflectionStage({ signal, item, turn, followed: row.followed });
    return { ...row, stage, category: signal.category, turnId: signal.turnId,
      itemVersion: item?.version ?? null, exposureIds: appearance.exposureIds,
      ...(afterTurn ? { attributionStatus: learnedLater, firstWriteOrdinal: firstWrite, turnEndOrdinal: turnEnd } : {}) };
  }
  evidence(ids, job) {
    const refs = array(ids, 'sourceIds', 20).map(id => {
      const row = job.input.sources.find(source => source.id === id);
      if (!row?.ref || !this.resolveSource(row.ref)) fail('REFLECTION_SOURCE', 'Fix must cite an available source from a frozen turn');
      return row.ref;
    });
    if (!refs.length) fail('REFLECTION_SOURCE', 'Fix must cite original evidence');
    return unique(refs);
  }

  method(detail, job, refs) {
    const target = this.repo.get('tree_items', text(detail.serves, 'serves', 512));
    if (!target || !['fact', 'understanding'].includes(target.kind) || target.lifecycle !== 'active' || target.stale ||
        !job.input.allowedIds.nodeIds.includes(target.nodeId)) fail('METHOD_TARGET_INVALID', 'A method must serve an active claim in scope');
    shape(detail.extra, ['kind', 'text']);
    let expectedEffect = detail.expectedEffect;
    const subject = expectedEffect?.subject;
    if (subject) {
      const allowed = subject.kind === 'item' ? job.input.knownItems.some(item => item.id === subject.id)
        : subject.kind === 'goal' ? job.input.allowedIds.nodeIds.includes(subject.id) : subject.kind === 'source';
      if (!allowed) fail('REFLECTION_TARGET', 'The expected effect must name an available subject');
      expectedEffect = { ...expectedEffect, subject: freezeSignalSubject(subject, job.input) };
    }
    return linkedMethodInput({ ...detail, short: detail.short ?? null, long: detail.long ?? null, expectedEffect }, target.id, refs);
  }

  fix(row, { job, requestId, attributions, catalog, service }) {
    shape(row, ['op', 'itemId', 'signalIds', 'reason', 'sourceIds', 'detail'], ['itemVersion']);
    text(row.reason, 'reason');
    if (!row.detail || typeof row.detail !== 'object' || Array.isArray(row.detail)) fail('INVALID_SHAPE', 'Fix detail must be an object');
    oneOf(row.op, Object.keys(permissions), 'reflection operation');
    const bindings = array(row.signalIds, 'signalIds', 200).map(id => {
      const attribution = attributions.get(id);
      if (attribution?.attributionStatus === learnedLater)
        fail('REFLECTION_LEARNED_LATER', 'The candidate was first written after this signal turn ended');
      if (!attribution || attribution.itemId !== row.itemId || !permissions[row.op].includes(attribution.stage))
        fail('REFLECTION_PHASE', 'Operation does not match the recorded phase of the cited signal');
      return attribution;
    });
    if (!bindings.length) fail('REFLECTION_PHASE', 'A fix requires a valid signal attribution');
    const refs = this.evidence(row.sourceIds, job), human = refs.some(ref => {
      const source = this.resolveSource(ref);
      return source?.role === 'user' && source.origin === 'user';
    });
    if (row.op === 'write') {
      if (row.itemId !== null) fail('REFLECTION_TARGET', 'Write requires evidence of a missing item');
      const detail = row.detail, kind = oneOf(detail.kind, ['fact', 'understanding', 'method'], 'kind');
      if (!job.input.allowedIds.nodeIds.includes(detail.nodeId)) fail('OUT_OF_SCOPE', 'New item is outside the candidate goals');
      if (kind === 'method') shape(detail, ['kind', 'nodeId', 'serves', 'extra'], ['short', 'long', 'sourceIds', 'expectedEffect']);
      else shape(detail, ['kind', 'nodeId', 'content', 'source'], ['sourceIds']);
      const partition = { fact: 'facts', understanding: 'understandings', method: 'methods' }[kind];
      const proposal = kind === 'method' ? this.method(detail, job, refs) : { content: detail.content, source: detail.source, sourceRefs: refs };
      if (kind === 'fact' && !human) fail('REFLECTION_USER_SOURCE', 'A fact requires original user evidence');
      const result = service.commitProposal({ requestId, expected: {}, input: { nodeId: detail.nodeId, [partition]: [proposal] } }).result[partition];
      if (result.status !== 'applied') fail(result.code, result.reason);
      const fresh = this.repo.get('tree_items', result.itemIds[0]);
      this.repo.save('tree_items', { ...fresh, producerRole: 'verification', producerJobId: job.id, sourceTurnId: bindings[0].turnId }, fresh.revision);
      return { item: fresh, previous: null, bindings, refs };
    }
    const frozen = catalog.get(row.itemId), item = this.repo.get('tree_items', row.itemId);
    if (!item || !frozen || item.activeVersion !== frozen.version || row.itemVersion !== frozen.version ||
        item.nodeId !== frozen.nodeId || item.stale || item.lifecycle !== (frozen.subsumed ? 'subsumed' : 'active'))
      fail('VERSION_CONFLICT', 'Fix refers to a changed item version');
    if (item.userProtected) fail('USER_PROTECTED', 'Protected items only allow a user-facing note');
    if (['rewrite', 'withdraw', 'mark_changed'].includes(row.op) && service.version(item.id, item.activeVersion).model) {
      const node = this.builder.node(job.nodeIds[0]);
      if (!this.repo.ancestors(node.id).some(n => n.id === item.nodeId)) fail('OUT_OF_SCOPE', 'Review requires a model on the current path');
      const review = { itemId: item.id, version: item.activeVersion, refs };
      this.repo.save('tree_nodes', { ...node, modelReviews: [...(node.modelReviews ?? []), review] }, node.revision);
      return { deferred: true, item, refs };
    }
    const expected = { ['tree_items:' + item.id]: item.revision };
    if (row.op === 'restore') {
      shape(row.detail, []);
      service.restore({ requestId, expected, input: { itemId: item.id, version: item.activeVersion, sourceRefs: refs } });
      return { item, previous: item, bindings, refs };
    }
    if (item.kind === 'fact' && ['mark_changed', 'rewrite'].includes(row.op) && !human)
      fail('REFLECTION_USER_SOURCE', 'A fact change requires original user evidence');
    const change = {};
    if (row.op === 'move') {
      shape(row.detail, ['toNodeId']);
      if (!job.input.allowedIds.nodeIds.includes(row.detail.toNodeId)) fail('OUT_OF_SCOPE', 'Move destination is outside the candidate goals');
      change.toNodeId = row.detail.toNodeId;
    } else if (row.op === 'harden') {
      shape(row.detail, ['hooks']);
      if (item.kind !== 'method') fail('METHOD_REQUIRED', 'Only a method supports hooks');
      const old = this.repo.get('tree_item_versions', itemVersionKey(item.id, item.activeVersion));
      const hooks = array(row.detail.hooks, 'hooks', 8);
      if (!hooks.length) fail('REFLECTION_HOOK', 'A hook repair must include a hook');
      change.replacement = { ...old.content, hooks: unique([...old.content.hooks, ...hooks]), scriptRequests: [] };
    } else if (row.op === 'rewrite') {
      if (item.kind === 'method') {
        shape(row.detail, ['serves', 'extra'], ['short', 'long', 'nodeId', 'sourceIds', 'expectedEffect']);
        const old = this.repo.get('tree_item_versions', itemVersionKey(item.id, item.activeVersion));
        if (row.detail.nodeId && row.detail.nodeId !== item.nodeId) fail('OUT_OF_SCOPE', 'Rewrite cannot move the item');
        change.replacement = { ...this.method(row.detail, job, refs), kind: old.content.kind, hooks: old.content.hooks };
        if (!change.replacement.expectedEffect && Object.hasOwn(MEASUREMENT_LABELS, old.content.expectedEffect?.category))
          change.replacement.expectedEffect = old.content.expectedEffect;
      } else {
        shape(row.detail, ['content']);
        change.replacement = row.detail.content;
      }
    } else shape(row.detail, []);
    const exposureId = bindings.flatMap(binding => binding.exposureIds).find(id => {
      const exposure = this.repo.get('tree_exposures', id);
      return (exposure?.visibleItemVersions ?? exposure?.itemVersions ?? []).some(ref => ref.itemId === item.id && ref.version === item.activeVersion);
    }) ?? null;
    service.review({ requestId, expected,
      input: { itemId: item.id, version: item.activeVersion, exposureId, operation: row.op, reason: row.reason,
        sourceRefs: refs, windowId: job.id, opportunityRefs: [], ...change } });
    return { item, previous: item, bindings, refs };
  }

  applyResult(output, { job, requestId }) {
    this.jobs.assertCurrent(job);
    const [nodeId] = job.nodeIds, node = this.builder.node(nodeId);
    if (canonicalJson(job.input.reflection.base) !== canonicalJson(node.reflectedThroughSignal ?? null) ||
        job.input.scope.treeRevision !== this.repo.meta().treeRevision) fail('JOB_STALE', 'Reflection order or scope changed');
    const catalog = new Map(job.input.catalog.map(row => [row.id, row])), signals = new Map(job.input.signals.map(row => [row.id, row])),
      turns = new Map(job.input.turns.map(row => [row.turnId, row]));
    const firstVersions = new Set(output.attributions.filter(row => catalog.has(row?.itemId))
      .map(row => 'tree_item_versions:' + itemVersionKey(row.itemId, 1)));
    const firstWrites = new Map();
    if (firstVersions.size) for (const event of this.repo.list('tree_change_events')) {
      for (const [index, key] of event.entityIds.entries()) {
        if (firstVersions.has(key) && event.beforeVersions[index] === 0)
          firstWrites.set(key, Math.min(firstWrites.get(key) ?? Infinity, event.ordinal));
      }
    }
    const actor = { kind: 'model', id: job.id, role: 'verification' };
    const service = new ItemService({ repository: this.repo, resolveSource: this.resolveSource,
      context: () => ({ actor, nodeIds: job.input.allowedIds.nodeIds, reflectionJob: job.id }) });
    return this.repo.command('applySignalReflection', { requestId, expected: job.inputRevisionSet,
      input: { jobId: job.id, nodeId, sourceRefs: job.input.sources.map(row => row.ref) } }, actor, () => {
      const attributions = new Map(), repaired = [], notes = [], rejected = [], touched = new Set();
      const reject = (partition, index, error) => {
        if (!(error instanceof Error) || typeof error.code !== 'string') throw error;
        rejected.push({ partition, index, code: error.code, message: error.message });
      };
      for (const [index, row] of output.attributions.entries()) {
        try {
          const result = this.attribution(row, { signals, catalog, turns, firstWrites });
          if (attributions.has(result.signalId)) fail('REFLECTION_DUPLICATE', 'One attribution per signal');
          attributions.set(result.signalId, result);
        } catch (error) { reject('attributions', index, error); }
      }
      for (const signal of signals.values()) if (!attributions.has(signal.id))
        rejected.push({ partition: 'attributions', signalId: signal.id, code: 'REFLECTION_MISSING_ATTRIBUTION', message: 'No valid attribution for this signal' });
      for (const [index, row] of output.fixes.entries()) {
        try {
          if (touched.has(row?.itemId)) fail('REFLECTION_DUPLICATE', 'One fix per item in a batch');
          const result = this.repo.transaction(() => {
            const result = this.fix(row, { job, requestId: digest([requestId, 'fix', index]), attributions, catalog, service });
            if (result.deferred) return result;
            const groups = new Map();
            for (const binding of result.bindings) {
              const original = this.repo.get('tree_signals', binding.signalId);
              const key = canonicalJson([binding.stage, binding.category, original?.subject ?? null]);
              const group = groups.get(key) ?? [];
              group.push(binding); groups.set(key, group);
            }
            for (const [key, group] of groups) this.repo.save('tree_repairs', {
              id: digest([requestId, 'reflection-repair', index, key]), itemId: result.item.id, itemVersion: result.previous?.activeVersion ?? 1,
              producerRole: result.previous?.producerRole ?? 'learning', producerJobId: result.previous?.producerJobId ?? null,
              stage: group[0].stage, category: group[0].category, type: row.op, sourceSignalIds: [...new Set(group.map(x => x.signalId))],
              ...(job.input.reflection.cursors ? { subject: this.repo.get('tree_signals', group[0].signalId).subject } : {}),
              exposureIds: [...new Set(group.flatMap(x => x.exposureIds))], nodeIds: [nodeId], reason: row.reason, requestId,
              evidenceRefs: result.refs, reflectionJobId: job.id, countsAsError: row.op === 'mark_changed' ? null : true,
            });
            return result;
          });
          if (row.itemId !== null) touched.add(row.itemId);
          if (result.deferred) notes.push({ itemId: result.item.id, what: '交由建模复核', sourceRefs: result.refs });
          else repaired.push({ itemId: result.item.id, op: row.op, signalIds: row.signalIds });
        } catch (error) { reject('fixes', index, error); }
      }
      for (const [index, row] of output.notes.entries()) {
        try {
          shape(row, ['itemId', 'what', 'sourceIds']); text(row.what, 'note');
          if (!catalog.has(row.itemId)) fail('REFLECTION_TARGET', 'Note names an unknown item');
          notes.push({ itemId: row.itemId, what: row.what, sourceRefs: this.evidence(row.sourceIds, job) });
        } catch (error) { reject('notes', index, error); }
      }
      const current = this.builder.node(nodeId);
      const { through, cursors } = job.input.reflection;
      this.repo.save('tree_nodes', { ...current, reflectedThroughSignal: through,
        ...(cursors ? { reflectedSignalGroups: { ...current.reflectedSignalGroups, ...cursors } } : {}) }, current.revision);
      return { attributions: [...attributions.values()], repaired, notes, rejected, through: job.input.reflection.through };
    }).result;
  }
}
