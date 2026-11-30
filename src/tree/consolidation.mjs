import { CONTRACT, canonicalJson, digest, fail } from './contracts.mjs';
import { validateOutput } from './prompts.mjs';
import { compactLearningSource } from './experience.mjs';

// Long tool output is kept by reference, by the same rule as learning; the
// marker names this input instead of learning. Ids, refs and hashes stay.
function compactConsolidationSource(source) {
  const compact = compactLearningSource(source); if (compact === source) return source;
  const text = compact.text.replace('未放入学习输入', '未放入本次输入');
  return { ...compact, text, content: [{ type: 'text', text }] };
}

export class ConsolidationService {
  constructor({ repository, experience, contextBuilder, jobs }) { Object.assign(this, { repo: repository, experience, builder: contextBuilder, jobs }); }
  plan(nodeId, reason) {
    if (!['leave_timeout', 'node_leave', 'node_complete'].includes(reason)) fail('SUMMARY_TRIGGER', 'Unknown consolidation trigger');
    const node = this.builder.node(nodeId), selected = this.experience.turns(nodeId);
    const previous = node.currentSummaryId && this.repo.get('tree_summaries', node.currentSummaryId);
    if (!selected.length) return null;
    const throughTurnIds = selected.map(turn => turn.id);
    const assignmentVersions = Object.fromEntries(selected.map(turn => [turn.id, turn.assignmentRevision]));
    const material = selected.map(turn => this.experience.material(turn));
    if (material.some(entry => entry.revokedRefs.length)) fail('SUMMARY_SOURCE_REVOKED', 'Do not silently summarize missing original evidence');
    const sourceWatermark = digest([throughTurnIds, assignmentVersions, material.map(entry => entry.nativeHash)]);
    if (!node.summaryNameStale && node.lastSummaryWatermark === sourceWatermark && previous?.reason === reason) return null;
    const ids = new Set(throughTurnIds);
    const jobs = this.repo.list('tree_jobs', job => job.role === 'learning' && job.status === 'committed' && job.nodeIds[0] === nodeId &&
      (job.input.turns ?? [job.input.currentTurn].filter(Boolean)).some(turn => ids.has(turn.turnId ?? turn.id)));
    const learningRecords = jobs.map(job => {
      if (job.invalidated || job.input.sources.some(source => !this.experience.sources.resolve(source.ref)))
        return { jobId: job.id, invalidated: true, reason: '来源已撤回或归属已纠正；旧输入和输出不再作为本节点整理依据。' };
      return { jobId: job.id, input: job.input, output: job.validatedResult, receipt: job.resultRef, invalidated: false };
    });
    return { nodeId, reason, throughTurnIds, assignmentVersions, material, sourceWatermark, learningRecords,
      previousSummaryId: previous?.id ?? null, previousVersion: previous?.version ?? null, nodeRevision: node.revision,
      coveredJobIds: jobs.map(job => job.id), recentJobIds: jobs.slice(-3).map(job => job.id) };
  }
  freeze(plan) {
    const context = this.builder.build([plan.nodeId], 'consolidation'), own = this.builder.node(plan.nodeId);
    const siblings = this.repo.list('tree_nodes', n => !n.deleted && n.parentId === own.parentId && n.id !== own.id).map(n => n.id);
    const items = this.builder.activeItems([...new Set([...context.ancestorPaths.flat(), ...siblings])]);
    const sources = [...new Map(plan.material.flatMap(m => m.sources).map(s => [s.id, s])).values()].map(compactConsolidationSource);
    const knownItems = items.map(({ item, version, method }) => ({ id: item.id, version: item.activeVersion, nodeId: item.nodeId, kind: item.kind, sourceKind: version.sourceKind, userProtected: item.userProtected, content: method ? { short: method.short, long: method.long } : version.content }));
    const { material: _material, learningRecords, ...summaryPlan } = plan;
    // Each covered learning keeps what it saw and produced. Its then-current
    // items, constraints and receipts are superseded by this input's own.
    // Absent fields stay absent: a saved record cannot hold undefined.
    const present = value => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined));
    const learningHistory = learningRecords.map(record => {
      if (!record.input) return present({ jobId: record.jobId, invalidated: true, reason: record.reason });
      return present({ jobId: record.jobId, input: present({ currentTurn: record.input.currentTurn, turnIds: record.input.turns?.map(t => t.turnId), sourceIds: record.input.sources.map(s => s.id) }), output: record.output, receipt: record.receipt, invalidated: record.invalidated });
    });
    const input = { inputVersion: CONTRACT, role: 'consolidation', scope: { nodeIds: [plan.nodeId], ancestorPaths: context.ancestorPaths, treeRevision: context.treeRevision }, sources, knownItems,
      allowedIds: { nodeIds: [...new Set(context.ancestorPaths.flat())], fileIds: [], subjectIds: [] }, trigger: { reason: plan.reason }, changeReceipts: [], summaryPlan, learningHistory, constraints: context.segments };
    const revisions = { [`tree_nodes:${plan.nodeId}`]: plan.nodeRevision };
    for (const turnId of plan.throughTurnIds) revisions[`tree_turns:${turnId}`] = this.repo.get('tree_turns', turnId).revision;
    for (const { item } of items) revisions[`tree_items:${item.id}`] = item.revision;
    return { input, revisions };
  }
  applyResult(result, { job, requestId }) {
    const output = validateOutput('consolidation', result, job.input), plan = job.input.summaryPlan, current = this.plan(plan.nodeId, plan.reason);
    if (!current || current.sourceWatermark !== plan.sourceWatermark || current.previousSummaryId !== plan.previousSummaryId) fail('JOB_STALE', 'Summary source assignment or previous version changed');
    const node = this.builder.node(plan.nodeId), version = (plan.previousVersion ?? 0) + 1, id = digest(['summary', node.id, version]);
    const sourceRefs = [...new Map(job.input.sources.map(s => [canonicalJson(s.ref), s.ref])).values()];
    return this.repo.command('commitTreeSummary', { requestId, expected: job.inputRevisionSet, input: { nodeId: node.id, jobId: job.id, sourceWatermark: plan.sourceWatermark, sourceRefs } }, { kind: 'model', id: job.id, role: 'consolidation' }, () => {
      const { oneLine, ...body } = output.summary;
      // setDown only marks that the goal may have been put down; the status
      // stays as it is until the user says so.
      const setDown = ['node_leave', 'leave_timeout'].includes(plan.reason) && output.setDown ? { reason: output.setDown.reason, sourceIds: output.setDown.sourceIds } : null;
      this.repo.save('tree_summaries', { id, nodeId: node.id, version, oneLine, body, throughTurnIds: plan.throughTurnIds, sourceRefs, previousVersion: plan.previousVersion,
        sourceWatermark: plan.sourceWatermark, assignmentVersions: plan.assignmentVersions, coveredJobIds: plan.coveredJobIds, recentJobIds: plan.recentJobIds, reason: plan.reason, jobId: job.id,
        ...(output.kept?.length ? { kept: output.kept } : {}), ...(setDown ? { setDown } : {}) });
      this.repo.save('tree_nodes', { ...node, currentSummaryId: id, lastSummaryWatermark: plan.sourceWatermark, summaryNameStale: false }, node.revision);
      // Broaden/retrospect remain versioned proposals for B5; this service never
      // silently grants them item/method activation authority.
      return { summaryId: id, version, nodeId: node.id, proposals: { broaden: output.broaden, retrospect: output.retrospect } };
    });
  }
  departedGoals() {
    // Use durable turn order to distinguish a move to another goal from
    // several independent replies settling in a different order.
    const turns = this.repo.list('tree_turns'), settled = turns.filter(t => t.status === 'settled');
    const byId = new Map(settled.map(t => [t.id, t])), lastOwn = new Map(), open = new Set();
    for (const t of turns) if (t.status === 'open') for (const id of t.nodeIds) open.add(id);
    // Native turn numbers only order turns within a session. If admissions
    // across sessions share a timestamp, use the durable attribution order,
    // not the session id or which of two concurrent replies settled first.
    let ordinals;
    const ordinal = id => {
      if (!ordinals) {
        ordinals = new Map();
        for (const event of this.repo.list('tree_change_events', e => e.commandType === 'applyAttribution')) {
          for (const entity of event.entityIds) if (entity.startsWith('tree_turns:')) ordinals.set(entity.slice('tree_turns:'.length), event.ordinal);
        }
      }
      return ordinals.get(id);
    };
    const order = (a, b) => {
      if (a.sessionId === b.sessionId) return a.nativeTurn - b.nativeTurn;
      const start = a.startedAt.localeCompare(b.startedAt);
      if (start) return start;
      const first = ordinal(a.id), second = ordinal(b.id);
      return first === undefined || second === undefined ? 0 : first - second;
    };
    for (const link of this.repo.list('tree_links', l => l.active)) {
      const turn = byId.get(link.turnId), last = lastOwn.get(link.nodeId);
      if (turn && (!last || order(turn, last) > 0)) lastOwn.set(link.nodeId, turn);
    }
    const result = [];
    for (const node of this.repo.list('tree_nodes', n => !n.deleted && n.status === 'active' && n.lastOwnTurnAt)) {
      const last = lastOwn.get(node.id);
      if (!last || open.has(node.id)) continue;
      if (!node.summaryNameStale && !settled.some(t => !t.nodeIds.includes(node.id) && order(t, last) > 0)) continue;
      result.push(node.id);
    }
    return result;
  }
  dueGoals(at = this.repo.now()) {
    const now = Date.parse(at);
    return this.repo.list('tree_nodes', node => !node.deleted && node.lastOwnTurnAt).filter(node => {
      const timeout = this.repo.ancestors(node.id).reverse().map(goal => this.repo.get('tree_parameters', digest(['parameter', 'leaveTimeoutHours', goal.id])))
        .find(Boolean)?.value ?? 24;
      return now - Date.parse(node.lastOwnTurnAt) >= timeout * 3600000;
    }).map(node => node.id);
  }
  departed(onError = () => {}) { return this.plans(this.departedGoals(), 'node_leave', onError); }
  due(at = this.repo.now(), onError = (_nodeId, error) => { throw error; }) { return this.plans(this.dueGoals(at), 'leave_timeout', onError); }
  plans(nodeIds, reason, onError) {
    return nodeIds.flatMap(id => {
      try { return [this.plan(id, reason)].filter(Boolean); }
      catch (error) { onError(id, error); return []; }
    });
  }
}
