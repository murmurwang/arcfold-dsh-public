import { CONTRACT, canonicalJson, digest, fail } from './contracts.mjs';
import { ItemService } from './items.mjs';
import { retiredJob } from './jobs.mjs';
import { validateOutput, resolveSourceIds, consolidationReason, RETROSPECT_REASONS } from './prompts.mjs';
import { itemInput, proposalInput } from './learning.mjs';

const unique = values => [...new Map(values.map(v => [canonicalJson(v), v])).values()];
const versionKey = (id, version) => digest(['item_version', id, version]);
// Prompt versions frozen into jobs by 0.5.x, when review roles only reported.
// A job keeps the meaning it was frozen with, so these still only report.
export const REPORT_ONLY_PROMPTS = Object.freeze(['arcfold.tree.consolidation/4.0.0', 'arcfold.tree.verification/4.0.0']);

export class VerificationService {
  constructor({ repository, contextBuilder, jobs, modelConfig }) {
    Object.assign(this, { repo: repository, builder: contextBuilder, jobs, config: modelConfig });
    this.resolveSource = contextBuilder.resolveSource;
  }
  enqueueCorrection(intent) {
    const key = digest(['assignment-source-recheck', intent.id]);
    const existing = this.repo.get('tree_jobs', digest(['model_job', 'verification', key]));
    // A failed or unknown request remains this intent's owner. Never recreate
    // it with a newer prompt, model selection or item revision on restart.
    if (existing) {
      if (retiredJob(existing)) fail('JOB_STALE', 'The correction target is a retired supplement');
      return existing;
    }
    const item = this.repo.get('tree_items', intent.input.itemId), turn = this.repo.get('tree_turns', intent.input.turnId);
    if (!item || item.lifecycle !== 'active' || !item.stale || item.staleReason !== 'assignment_corrected' || item.activeVersion !== intent.input.itemVersion ||
        turn?.assignmentRevision !== intent.input.assignmentRevision || turn.nodeIds.includes(item.nodeId)) fail('JOB_STALE', 'Correction target or assignment has changed');
    if (item.kind === 'supplement') fail('JOB_STALE', 'The correction target is a retired supplement');
    const version = this.repo.get('tree_item_versions', versionKey(item.id, item.activeVersion));
    const originalRefs = new Set(version.sourceRefs.map(canonicalJson));
    const turns = this.repo.list('tree_turns', t => (t.experienceRefs ?? t.sourceRefs).some(r => originalRefs.has(canonicalJson(r))));
    const retained = version.sourceRefs.filter(ref => {
      const owners = turns.filter(t => (t.experienceRefs ?? t.sourceRefs).some(r => canonicalJson(r) === canonicalJson(ref)));
      return !owners.length || owners.some(t => t.nodeIds.includes(item.nodeId) && t.status === 'settled');
    });
    const sources = unique(retained.map(ref => { const source = this.resolveSource(ref); if (!source) fail('SOURCE_CHANGED', 'A remaining source is unavailable'); return source; }));
    if (!sources.length) fail('RECHECK_EVIDENCE_MISSING', 'No remaining evidence can support a model recheck');
    const node = this.builder.node(item.nodeId), path = this.repo.ancestors(node.id).map(n => n.id);
    const known = itemInput({ item, version, method: item.kind === 'method' ? this.repo.get('tree_methods', digest(['method', item.id, item.activeVersion])) : null });
    // The old claim is the review target, not new evidence. Removed raw refs
    // stay in the historical version and never enter this frozen request.
    if (item.kind === 'method') { known.content = { ...known.content }; delete known.content.sourceRefs; }
    const input = { inputVersion: CONTRACT, role: 'verification', outputProtocol: 'assignment-source-recheck-v1', scope: { nodeIds: [node.id], ancestorPaths: [path], treeRevision: this.repo.meta().treeRevision },
      sources, knownItems: [known], allowedIds: { nodeIds: path, subjectIds: [item.id], fileIds: [], opportunitySourceIds: [], clusters: [], nodeVersions: [], summaryVersions: [] }, changeReceipts: [],
      sourceRecheck: { intentId: intent.id, itemId: item.id, itemVersion: item.activeVersion, removedSourceCount: version.sourceRefs.length - retained.length },
      assignmentRevision: turn.assignmentRevision, exposures: [], effects: [], trace: [], reviewNodeIds: [node.id], clusters: [],
      window: { id: key, nodeId: node.id, reason: 'assignment_correction' } };
    const revisionSet = { ['tree_items:' + item.id]: item.revision, ['tree_nodes:' + node.id]: node.revision };
    for (const row of turns) revisionSet['tree_turns:' + row.id] = row.revision;
    return this.jobs.enqueue({ role: 'verification', key, nodeIds: [node.id], input, revisionSet, config: this.config('verification', { turnId: turn.id, nodeIds: [node.id] }),
      trigger: { kind: 'assignment_correction', producerRole: 'program', intentId: intent.id, turnId: turn.id, assignmentRevision: turn.assignmentRevision } });
  }
  applyCorrection(output, { job, requestId }) {
    return this.repo.transaction(() => {
      this.jobs.assertCurrent(job);
      const invocation = job.invocationIds.map(id => this.repo.get('tree_invocations', id)).find(i => i?.jobId === job.id && i.role === 'verification' && i.inputHash === job.inputHash && i.state === 'result_received');
      if (!invocation) fail('EXPOSURE_REQUIRED', 'Source review requires its actual completed reader invocation');
      const target = job.input.sourceRecheck, exposureId = digest(['source-recheck-exposure', job.id]);
      const actor = { kind: 'model', id: job.id, role: 'verification' };
      this.repo.command('recordSourceRecheckExposure', { requestId: digest([requestId, 'exposure']), expected: {}, input: { jobId: job.id, invocationId: invocation.id } }, { kind: 'program', id: 'source-recheck' }, () => {
        this.repo.save('tree_exposures', { id: exposureId, kind: 'source_recheck', role: 'verification', invocationId: invocation.id, modelSessionId: job.nativeSessionId,
          nodeIds: job.nodeIds, itemVersions: [{ itemId: target.itemId, version: target.itemVersion }], summaryVersions: [], renderedHash: job.inputHash,
          treeRevision: job.input.scope.treeRevision, boundaryIndex: invocation.stepStartSeq, inputHash: job.inputHash, requestHash: invocation.requestHash, revoked: false });
        return { exposureId };
      });
      const service = new ItemService({ repository: this.repo, resolveSource: this.resolveSource, context: () => ({ actor, nodeIds: job.nodeIds, sourceRecheck: { jobId: job.id, exposureId } }) });
      const op = output.operations[0], probe = output.probes[0];
      const action = op ?? probe;
      const replacement = op?.op === 'rewrite' ? job.input.knownItems[0].kind === 'method' ? proposalInput({ methods: [op.detail.replacement] }, job.input).methods[0] : op.detail.replacement.content : undefined;
      const receipt = service.recheckSources({ requestId: digest([requestId, 'source-review']), expected: job.inputRevisionSet, input: {
        itemId: target.itemId, version: target.itemVersion, operation: op?.op ?? 'probe', reason: op?.reason ?? probe.what,
        sourceRefs: resolveSourceIds(action.evidence, job.input), ...(replacement === undefined ? {} : { replacement }),
      } }).result;
      this.repo.command('completeSourceRecheckIntent', { requestId: digest([requestId, 'intent']), expected: {}, input: { intentId: target.intentId, jobId: job.id } }, { kind: 'program', id: 'source-recheck' }, () => {
        const intent = this.repo.get('tree_jobs', target.intentId);
        this.repo.save('tree_jobs', { ...intent, status: 'committed', ownedJobId: job.id }, intent.revision); return { intentId: intent.id };
      });
      return { sourceRecheck: receipt };
    });
  }
  applyResult(result, context) {
    if (!context.job.input.sourceRecheck) fail('JOB_STALE', 'Earlier routine verification is retained as history');
    return this.applyCorrection(validateOutput('verification', result, context.job.input), context);
  }
}

/** B3 owns summaries; B5 applies its already-validated relocation/proposals. */
export class ConsolidationReflection {
  constructor({ repository, consolidation, resolveSource, writerRouter }) { Object.assign(this, { repo: repository, consolidation, resolveSource, writers: writerRouter }); }
  applyResult(result, context) {
    const { job, requestId } = context, output = validateOutput('consolidation', result, job.input), nodeId = job.nodeIds[0], reason = consolidationReason(job.input);
    if (REPORT_ONLY_PROMPTS.includes(job.prompt.version)) {
      if (reason === 'node_complete' && this.repo.get('tree_nodes', nodeId).status !== 'completed') fail('JOB_STALE', 'Node is no longer completed');
      return { ...this.consolidation.applyResult(output, context).result, moved: [], retrospect: { status: 'report_only' } };
    }
    if (!RETROSPECT_REASONS.includes(reason) && (output.retrospect.understandings.length || output.retrospect.methods.length)) fail('RETROSPECT_TRIGGER', 'Retrospection requires completing or leaving the goal');
    if (reason === 'node_complete' && this.repo.get('tree_nodes', nodeId).status !== 'completed') fail('JOB_STALE', 'Node is no longer completed');
    return this.repo.transaction(() => {
      const summary = this.consolidation.applyResult(output, context), moved = [];
      for (const [index, proposal] of output.broaden.entries()) {
        const item = this.repo.get('tree_items', proposal.id);
        if (!item || item.nodeId !== nodeId || item.activeVersion !== proposal.version || item.kind !== proposal.kind || item.userProtected || item.lifecycle !== 'active') fail('JOB_STALE', 'Only this node’s current unprotected item can be broadened');
        const version = this.repo.get('tree_item_versions', versionKey(item.id, item.activeVersion));
        if (version.sourceKind === 'unknown' || version.sourceRefs.some(ref => !this.resolveSource(ref)) || !this.repo.ancestors(nodeId).some(n => n.id === proposal.toNodeId && n.id !== nodeId)) fail('PROMOTION_SCOPE', 'Promotion requires eligible evidence and an actual ancestor');
        this.repo.command('broadenLearnedItem', { requestId: digest([requestId, 'broaden', index]), expected: { ['tree_items:' + item.id]: item.revision }, input: { ...proposal, sourceRefs: resolveSourceIds(proposal.sourceIds, job.input) } }, { kind: 'model', id: job.id, role: 'consolidation' }, () => {
          this.repo.save('tree_items', { ...item, nodeId: proposal.toNodeId, validation: 'unverified', originChain: [...new Set([...(item.originChain ?? [item.originNodeId]), proposal.toNodeId])], promotionReason: proposal.reason }, item.revision);
          for (const h of this.repo.list('tree_hooks', h => h.methodId === item.id && h.enabled)) this.repo.save('tree_hooks', { ...h, scopeNodeId: proposal.toNodeId }, h.revision);
          for (const e of this.repo.list('tree_exposures', e => !e.revoked && e.itemVersions.some(v => v.itemId === item.id))) this.repo.save('tree_exposures', { ...e, revoked: true, invalidationReason: 'scope_broadened' }, e.revision);
          return { itemId: item.id, nodeId: proposal.toNodeId };
        }); moved.push(item.id);
      }
      // A completed node leaves the background of later work, so what its
      // completion teaches is kept one level up, where sibling work reads it.
      // A goal that was only left may be resumed, so it keeps what it taught.
      const targetId = reason === 'node_complete' ? this.repo.get('tree_nodes', nodeId).parentId ?? nodeId : nodeId;
      const service = new ItemService({ repository: this.repo, resolveSource: this.resolveSource, context: () => ({ actor: { kind: 'model', id: job.id, role: 'consolidation' }, nodeIds: [...new Set([nodeId, targetId])] }) });
      const proposals = service.commitLegacyProposal({ requestId: digest([requestId, 'retrospect']), expected: {}, input: { ...proposalInput(output.retrospect, job.input), nodeId: targetId } }).result;
      recordOrigins(this.repo, [...(proposals.understandings.itemIds ?? []), ...(proposals.methods.itemIds ?? [])], job, digest([requestId, 'retrospect-origin']));
      for (const id of proposals.methods.itemIds ?? []) { if (this.repo.get('tree_items', id).lifecycle === 'draft' && !this.writers) fail('WRITER_ROUTER_REQUIRED', 'Retrospective scripts require owned jobs'); this.writers?.enqueueDraft(id, job); }
      return { ...summary.result, moved, retrospect: proposals };
    });
  }
}

function recordOrigins(repo, ids, job, requestId) {
  return repo.command('recordReflectionOrigins', { requestId, expected: {}, input: { itemIds: ids, jobId: job.id } }, { kind: 'program', id: 'reflection' }, () => {
    for (const id of ids) { const item = repo.get('tree_items', id); repo.save('tree_items', { ...item, producerJobId: job.id, producerRole: job.role, producerWindowId: job.input.window?.id ?? null }, item.revision); }
    return { itemIds: ids };
  });
}
