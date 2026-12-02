import { freezeSignalSubject } from './signals.mjs';
import { MEASUREMENT_SOURCE_RECHECK } from './measurement-signals.mjs';
import { digest, fail } from './contracts.mjs';
import { ItemService } from './items.mjs';
import { resolveSourceIds } from './prompts.mjs';
import { ScriptWriter } from './script-writer.mjs';

const program = { kind: 'program', id: 'tree-learning' };
export function itemInput({ item, version, method, previous }) {
  return { id: item.id, version: item.activeVersion, nodeId: item.nodeId, kind: item.kind, sourceKind: version.sourceKind, userProtected: item.userProtected,
    originNodeId: item.originNodeId, originChain: item.originChain, content: version.content, ...(previous ? { previous } : {}), method: method ?? null, validation: item.validation };
}
export function proposalInput(output, envelope) {
  const refs = ids => resolveSourceIds(ids, envelope);
  const method = proposal => {
    const { sourceIds, origin: _origin, ...value } = proposal;
    if (envelope.outputProtocol === MEASUREMENT_SOURCE_RECHECK) {
      const effect = value.expectedEffect;
      return { ...value, expectedEffect: effect?.subject ? { ...effect, subject: freezeSignalSubject(effect.subject, envelope) } : effect,
        sourceRefs: refs(sourceIds) };
    }
    const category = envelope.trigger.directRequirement?.category;
    return { ...value, expectedEffect: value.expectedEffect ?? { category, change: ['approved', 'adopted_proposal', 'confirmed_inference', 'proceeded'].includes(category) ? 'more' : 'less', text: `遵守本轮明确要求（${category}）` }, sourceRefs: refs(sourceIds) };
  };
  return { nodeId: envelope.scope.nodeIds[0], understandings: (output.understandings ?? []).map(({ sourceIds, origin: _origin, ...value }) => ({ ...value, sourceRefs: refs(sourceIds) })),
    methods: (output.methods ?? []).map(method), supplements: (output.supplements ?? []).map(({ sourceIds, ...value }) => {
      const actual = refs(sourceIds); if (!actual.some(ref => envelope.sources.some(s => digest(s.ref) === digest(ref) && s.role === 'user' && s.origin === 'user'))) fail('SUPPLEMENT_USER_REQUIRED', 'Learning supplements need a real user requirement');
      return { ...value, sourceRefs: actual, traitEvidence: actual, universalStopgap: false };
    }), revisions: (output.revisions ?? []).map(({ sourceIds, correctionEvidence: _evidence, ...value }) => ({ ...value, sourceRefs: refs(sourceIds) })),
    ...(output.developments?.length ? { developments: output.developments.map(({ sourceIds, ...value }) => ({ ...value, sourceRefs: refs(sourceIds) })) } : {}) };
}
/** Routes script creation only. Execution remains the separate native main tool. */
export class WriterRouter {
  constructor({ repository, jobs, modelConfig, artifacts, createWriterOptions, defineTool }) { Object.assign(this, { repo: repository, jobs, config: modelConfig, artifacts, createWriterOptions, defineTool }); this.instances = new Map(); }
  request(input, { job, callId, nodeId, exposureId }) {
    // B7 supplies these identities after validating the live native main call.
    // Neither the model tool arguments nor generated files select an owner.
    if (job.role !== 'main' || !job.nodeIds.includes(nodeId) || !callId) fail('MAIN_REQUIRED', 'An admitted native main call in this node is required');
    this.jobs.assertCurrent(job);
    const requestId = digest(['main-script-request', job.id, callId]), old = this.repo.get('tree_receipts', digest(['receipt', requestId]));
    if (old) { if (old.result.requestHash !== digest(input)) fail('IDEMPOTENCY_CONFLICT', 'Native script request changed'); return old.result; }
    const sourceRefs = resolveSourceIds(input.evidenceIds, job.input);
    if (!sourceRefs.length) fail('WRITER_REQUEST_SOURCE', 'evidenceIds must include a current evidence id');
    if (input.fileRefs.some(id => !job.input.allowedIds.fileIds?.includes(id))) fail('WRITER_REQUEST_SOURCE', 'fileRefs accepts only supplied logical file ids, not paths. If no file ids were supplied use []; describe workspace paths in purpose for the author to inspect.');
    const scriptRequest = { purpose: input.purpose, evidence: input.evidenceIds, files: input.fileRefs };
    const service = new ItemService({ repository: this.repo, resolveSource: this.artifacts.resolveSource, context: () => ({ actor: program }) });
    return this.repo.transaction(() => {
      let methodId = input.methodId;
      if (methodId) {
        const item = this.repo.get('tree_items', methodId);
        if (!item || item.nodeId !== nodeId || item.kind !== 'method' || item.lifecycle !== 'active' || item.activeVersion !== input.expectedVersion || item.userProtected) fail('METHOD_REQUEST_SCOPE', 'Existing script request must target an own current unprotected method');
        const version = this.repo.get('tree_item_versions', digest(['item_version', item.id, item.activeVersion]));
        service.review({ requestId: digest([requestId, 'draft']), expected: { ['tree_items:' + item.id]: item.revision }, input: { itemId: item.id, version: item.activeVersion, exposureId, operation: 'rewrite', reason: '当前主轮请求制作脚本', sourceRefs,
          windowId: requestId, opportunityRefs: [], replacement: { ...version.content, scriptRequests: [scriptRequest] } } });
      } else {
        const proposed = { kind: 'technique', short: null, long: { name: '当前明确请求的脚本', description: '按当前委托制作并提供调用说明', whenToUse: '', steps: input.purpose, pitfalls: '', verify: '' }, hooks: [], scriptRequests: [scriptRequest],
          expectedEffect: { category: 'explicit_approval', change: 'more', text: '用户明确认可脚本可供调用' }, sourceRefs };
        const receipt = service.commitLegacyProposal({ requestId: digest([requestId, 'draft']), expected: {}, input: { nodeId, understandings: [], methods: [proposed], supplements: [] } }).result;
        if (receipt.methods.status !== 'applied') fail('SCRIPT_REQUEST_INVALID', receipt.methods.reason); methodId = receipt.methods.itemIds[0];
      }
      const jobs = this.enqueueDraft(methodId, job, { explicit: true });
      return this.repo.command('requestMethodScript', { requestId, expected: {}, input }, program, () => ({ methodId, jobId: jobs[0].id, state: 'queued', requestHash: digest(input) })).result;
    });
  }
  enqueueDraft(methodId, parentJob, { explicit = false } = {}) {
    const item = this.repo.get('tree_items', methodId); if (!item || item.lifecycle !== 'draft') return [];
    const bundle = this.repo.get('tree_methods', digest(['method', methodId, item.draftVersion]));
    return bundle.pendingScriptRequests.map((request, requestIndex) => {
      const key = digest(['write-method-script', methodId, item.draftVersion, requestIndex]), prior = this.repo.get('tree_jobs', digest(['model_job', 'script_writer', key])); if (prior) return prior;
      // Writers need the original evidence, not the learning input's reference.
      const sources = parentJob.input.sources.filter(s => request.evidence.includes(s.id)).map(s => s.elided ? this.resolveSource(s.ref) ?? s : s);
      if (sources.length !== new Set(request.evidence).size || !sources.length || request.files.some(id => !parentJob.input.allowedIds.fileIds?.includes(id))) fail('WRITER_REQUEST_SOURCE', 'Script request must bind its source and allowed file references');
      const binding = { methodId, draftVersion: item.draftVersion, requestIndex, scriptId: digest(['method-script', methodId, item.draftVersion, requestIndex]), version: 1 };
      return this.jobs.enqueue({ role: 'script_writer', key, nodeIds: [item.nodeId], revisionSet: { ['tree_items:' + item.id]: item.revision }, config: this.config('script_writer', { parentJobId: parentJob.id, nodeIds: [item.nodeId] }),
        trigger: { kind: explicit ? 'explicit_script_request' : 'learned_script_request', producerRole: parentJob.role, methodId, parentJobId: parentJob.id },
        input: { scope: { nodeIds: [item.nodeId], ancestorPaths: [this.repo.ancestors(item.nodeId).map(n => n.id)], treeRevision: this.repo.meta().treeRevision }, sources, knownItems: [], allowedIds: { nodeIds: [item.nodeId], fileIds: request.files, subjectIds: [] }, changeReceipts: [], request, binding } });
    });
  }
  writer(job) {
    if (job.role !== 'script_writer') fail('WRITER_BINDING', 'Only an owned writer job may mount these tools');
    let writer = this.instances.get(job.id);
    if (!writer) {
      const options = this.createWriterOptions(job);
      writer = new ScriptWriter({ ...options, repository: this.repo, artifacts: this.artifacts, binding: { ...job.input.binding, jobId: job.id }, assertJob: id => {
        const current = this.jobs.get(id); this.jobs.assertCurrent(current); return ['prepared', 'submitted', 'result_received', 'validated', 'committed'].includes(current.status);
      } }); this.instances.set(job.id, writer);
    }
    return writer;
  }
  mount(agentContext, job) { this.writer(job).mount(agentContext, this.defineTool); }
  applyResult(output, { job }) { return this.writer(job).verifyFinal(output); }
  activateReady(methodId, draftVersion) {
    const item = this.repo.get('tree_items', methodId);
    if (item?.lifecycle === 'active' && item.activeVersion === draftVersion + 1) return { itemId: item.id, version: item.activeVersion, duplicate: true };
    if (!item || item.lifecycle !== 'draft' || item.draftVersion !== draftVersion) fail('JOB_STALE', 'Method draft changed before activation');
    const bundle = this.repo.get('tree_methods', digest(['method', methodId, draftVersion]));
    const jobs = bundle.pendingScriptRequests.map((_, index) => this.repo.get('tree_jobs', digest(['model_job', 'script_writer', digest(['write-method-script', methodId, draftVersion, index])])));
    if (jobs.some(j => !j || j.status !== 'committed')) return { itemId: methodId, state: jobs.some(j => j?.status === 'unknown') ? 'unknown' : jobs.some(j => ['failed', 'invalid_output', 'stale', 'cancelled'].includes(j?.status)) ? 'failed' : 'queued' };
    return this.artifacts.activate({ methodId, draftVersion, artifactIds: jobs.map(j => j.resultRef.artifactId), requestId: digest(['activate-method-scripts', methodId, draftVersion]) }).result;
  }
}
