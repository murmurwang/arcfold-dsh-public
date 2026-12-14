import { MEASUREMENT_LABEL_IDS } from './measurement-signals.mjs';
import { randomUUID } from 'node:crypto';
import { INDUCTION_PROTOCOL } from './induction-prompt.mjs';
import { REFLECTION_PROTOCOL } from './reflection-prompt.mjs';
import { array, canonicalJson, digest, fail, integer, oneOf, shape, text, validateLong, validateMethodLink, validateShort, validateSignalSubject, LEGACY_CATEGORIES } from './contracts.mjs';
import { DomainService } from './tree.mjs';

const versionId = (id, version) => digest(['item_version', id, version]);
const methodId = (id, version) => digest(['method', id, version]);
const linkedFields = ({ servesItemId, extra }) => servesItemId ? { servesItemId, extra } : {};
const METHOD_FIELDS = ['kind', 'short', 'long', 'hooks', 'scriptRequests', 'sourceRefs'];

export function isScopePromotionCandidate(item, version, nodeId) {
  return item?.nodeId === nodeId && ['understanding', 'method'].includes(item.kind) &&
    item.lifecycle === 'active' && !item.stale && !item.userProtected && item.validation !== 'refuted' &&
    !!version?.sourceRefs?.length && ['assistant_inferred', 'user_expressed'].includes(version.sourceKind);
}

function validateExpectation(effect, legacy) {
  if (effect == null && !legacy) return;
  if (!effect) fail('EXPECTATION_REQUIRED', 'An explicit expected effect is required');
  shape(effect, ['category', 'change', 'text'], ['subject']);
  oneOf(effect.category, legacy ? [...MEASUREMENT_LABEL_IDS, ...LEGACY_CATEGORIES] : MEASUREMENT_LABEL_IDS, 'category');
  if (effect.subject) validateSignalSubject(effect.subject);
  oneOf(effect.change, ['gone', 'less', 'more'], 'expected change');
  text(effect.text, 'expectation', 40);
}
export const HOOK_RULES = Object.freeze({
  user_message: { fields: ['userMessage'], actions: ['add_context'] },
  before_tool: { fields: ['toolName', 'command', 'filePath', 'earlierToolsInTurn', 'earlierFilesInTurn'], actions: ['block', 'ask_user', 'add_context'] },
  after_tool: { fields: ['toolName', 'command', 'filePath', 'isError', 'output'], actions: ['add_context'] },
  turn_end: { fields: ['toolsCalled', 'filesWritten', 'earlierToolsInTurn', 'earlierFilesInTurn'], actions: ['remind_user', 'continue'] },
  node_enter: { fields: ['nodeId', 'nodeName'], actions: ['add_context'] },
  node_leave: { fields: ['filesWrittenInNode'], actions: ['remind_user', 'leave_note'] },
  node_complete: { fields: ['filesWrittenInNode', 'completedBy'], actions: ['remind_user', 'block'] },
});
export function validateHook(hook) {
  shape(hook, ['moment', 'conditions', 'action', 'message']); const rule = HOOK_RULES[hook.moment];
  if (!rule) fail('INVALID_HOOK', 'Unknown hook moment'); oneOf(hook.action, rule.actions, 'hook action'); text(hook.message, 'hook message', 80, true);
  for (const condition of array(hook.conditions, 'conditions', 16)) {
    shape(condition, ['field', 'op', 'value']); oneOf(condition.field, rule.fields, 'hook field'); oneOf(condition.op, ['equals', 'contains', 'not_contains', 'starts_with', 'ends_with'], 'operator');
    if (typeof condition.value !== 'boolean') text(condition.value, 'condition value', 512, true);
    if (typeof condition.value === 'boolean' && condition.op !== 'equals') fail('INVALID_HOOK', 'Boolean values only support equality');
  }
}

export class ItemService extends DomainService {
  item(id) { const item = this.repo.get('tree_items', id); if (!item) fail('ITEM_NOT_FOUND', 'Item not found'); return item; }
  version(id, version) { const row = this.repo.get('tree_item_versions', versionId(id, version)); if (!row) fail('ITEM_VERSION_NOT_FOUND', 'Item version not found'); return row; }
  #writableItem(id) {
    const item = this.item(id);
    if (item.kind === 'supplement') fail('READ_ONLY_ITEM', 'Historical supplements are read-only');
    return item;
  }
  #newItem(kind, nodeId, content, refs, sourceKind, { lifecycle = 'active', userProtected = this.context().actor.kind === 'user', learningExample } = {}) {
    const id = randomUUID(); this.repo.save('tree_items', { id, kind, nodeId, activeVersion: lifecycle === 'active' ? 1 : null, draftVersion: lifecycle === 'draft' ? 1 : null, lifecycle, validation: 'unverified', userProtected, originNodeId: nodeId, originChain: [nodeId] });
    this.repo.save('tree_item_versions', { id: versionId(id, 1), itemId: id, version: 1, content, sourceKind, sourceRefs: refs, reason: 'proposal', ...(learningExample ? { learningExample } : {}) }); return id;
  }
  #textItem(kind, proposal, nodeId) {
    shape(proposal, ['content', 'source', 'sourceRefs'], ['learningExample']); text(proposal.content, 'content', 2000); oneOf(proposal.source, ['user_expressed', 'assistant_inferred', 'unknown'], 'source');
    const refs = this.refs(proposal.sourceRefs, { user: proposal.source === 'user_expressed' }); return this.#newItem(kind, nodeId, proposal.content, refs, proposal.source, { learningExample: this.#learningExample(proposal) });
  }
  #learningExample(proposal) {
    if (this.context().actor.role === 'learning') return proposal.learningExample;
  }
  #method(proposal, nodeId, { legacy, previous = null, sourceKind = 'assistant_inferred', userProtected = this.context().actor.kind === 'user' }) {
    const learningExample = this.#learningExample(proposal);
    if (Object.hasOwn(proposal, 'learningExample')) {
      const { learningExample: _, ...content } = proposal;
      proposal = content;
    }
    if (legacy) shape(proposal, [...METHOD_FIELDS, 'expectedEffect']);
    else {
      shape(proposal, METHOD_FIELDS, ['expectedEffect', 'servesItemId', 'extra']);
      validateMethodLink(proposal);
      const target = this.repo.get('tree_items', proposal.servesItemId);
      if (!target || !['fact', 'understanding'].includes(target.kind)) fail('METHOD_TARGET_INVALID', 'servesItemId must identify an existing fact or understanding');
    }
    oneOf(proposal.kind, ['collaboration', 'technique'], 'method kind');
    if (proposal.short === null && proposal.long === null) fail('TEXT_REQUIRED', 'A method requires short or long text');
    if (proposal.short !== null) validateShort(proposal.short); if (proposal.long !== null) validateLong(proposal.long);
    array(proposal.hooks, 'hooks', 8).forEach(validateHook);
    for (const request of array(proposal.scriptRequests, 'scriptRequests', 8)) {
      shape(request, ['purpose', 'evidence', 'files']); text(request.purpose, 'script purpose', 2000); array(request.evidence, 'evidence', 20).forEach(s => text(s, 'evidence id', 512)); array(request.files, 'files', 20).forEach(s => text(s, 'file reference', 512));
    }
    validateExpectation(proposal.expectedEffect, legacy);
    const refs = this.refs(proposal.sourceRefs, { user: sourceKind === 'user_expressed' }), lifecycle = proposal.scriptRequests.length ? 'draft' : 'active';
    const id = previous?.id ?? this.#newItem('method', nodeId, proposal, refs, sourceKind, { lifecycle, userProtected, learningExample }), version = previous ? previous.activeVersion + 1 : 1;
    if (previous) {
      this.#withdraw(previous, 'bundle_replaced');
      this.repo.save('tree_item_versions', { id: versionId(id, version), itemId: id, version, content: proposal, sourceKind, sourceRefs: refs, reason: 'bundle_replaced', supersedes: previous.activeVersion });
      this.replace('tree_items', this.item(id), { lifecycle, activeVersion: lifecycle === 'active' ? version : null, draftVersion: lifecycle === 'draft' ? version : null, validation: 'unverified' });
    }
    const hooks = proposal.hooks.map((h, index) => {
      const hookId = digest(['hook', id, index]), key = digest(['hook_version', hookId, version]);
      this.repo.save('tree_hooks', { ...h, id: key, hookId, methodId: id, version, scopeNodeId: nodeId, enabled: lifecycle === 'active' }); return { id: hookId, version };
    });
    this.repo.save('tree_methods', { id: methodId(id, version), itemId: id, version, short: proposal.short, long: proposal.long, scripts: previous ? this.repo.get('tree_methods', methodId(id, previous.activeVersion)).scripts : [], hooks, expectation: proposal.expectedEffect ?? null, ...linkedFields(proposal), evaluation: { status: 'unverified', windowId: null, evidenceIds: [] }, pendingScriptRequests: proposal.scriptRequests }); return id;
  }
  commitProposal(command) {
    return this.#commitProposal(command, false);
  }
  #currentUserRefs(refs) {
    const supplied = this.refs(refs, { user: true }), allowed = new Set((this.context().currentUserRefs ?? []).map(canonicalJson));
    if (this.context().actor.role !== 'main' || supplied.some(ref => !allowed.has(canonicalJson(ref))))
      fail('MEMORY_USER_SOURCE', 'A memory command requires the current main turn’s original user messages');
    return supplied;
  }
  remember(command) {
    return this.repo.command('rememberUserItem', command, this.actor(['main']), () => {
      const input = command.input;
      shape(input, ['nodeId', 'kind', 'content', 'sourceRefs']);
      this.node(input.nodeId); this.scoped(input.nodeId);
      const sourceRefs = this.#currentUserRefs(input.sourceRefs);
      oneOf(input.kind, ['fact', 'understanding', 'method'], 'item kind');
      let itemId;
      if (input.kind === 'method') {
        const target = this.#writableItem(input.content.servesItemId);
        this.scoped(target.nodeId);
        if (target.lifecycle !== 'active' || target.stale) fail('METHOD_TARGET_INVALID', 'The fact or understanding this method serves is unavailable');
        itemId = this.#method({ ...input.content, sourceRefs }, input.nodeId, { legacy: false, sourceKind: 'user_expressed', userProtected: true });
      } else {
        text(input.content, 'content', 2000);
        itemId = this.#newItem(input.kind, input.nodeId, input.content, sourceRefs, 'user_expressed', { userProtected: true });
      }
      const item = this.item(itemId);
      this.replace('tree_items', item, { producerRole: 'user', producerJobId: null });
      return { itemId, version: item.activeVersion };
    });
  }
  reviseFromUserTurn(command) {
    return this.repo.command('reviseUserItem', command, this.actor(['main']), () => {
      const input = command.input;
      shape(input, ['itemId', 'version', 'action', 'sourceRefs'], ['replacement']);
      const item = this.#writableItem(input.itemId);
      this.scoped(item.nodeId);
      this.repo.requireExpected(command, 'tree_items', item.id);
      if (item.lifecycle !== 'active' || item.stale || item.activeVersion !== input.version) fail('VERSION_CONFLICT', 'Target version is no longer current');
      const sourceRefs = this.#currentUserRefs(input.sourceRefs);
      oneOf(input.action, ['rewrite', 'withdraw'], 'memory action');
      if (input.action === 'withdraw') {
        this.#withdraw(item, 'user_turn_withdrawal');
        return { itemId: item.id, version: input.version, lifecycle: 'withdrawn' };
      }
      const old = this.version(item.id, item.activeVersion), version = old.version + 1;
      let content = input.replacement;
      if (item.kind === 'method') {
        shape(content, ['short', 'long']);
        if (!content.short && !content.long) fail('TEXT_REQUIRED', 'A method needs text');
        if (content.short) { content = { ...content, short: { basis: '', ...content.short } }; validateShort(content.short); }
        if (content.long) validateLong(content.long);
        content = { ...old.content, ...content, sourceRefs };
        this.#copyBundle(item, old.version, version, { short: content.short, long: content.long,
          evaluation: { status: 'unverified', windowId: null, evidenceIds: [] } });
      } else text(content, 'replacement', 2000);
      this.repo.save('tree_item_versions', { id: versionId(item.id, version), itemId: item.id, version, content, sourceKind: 'user_expressed',
        sourceRefs, supersedes: old.version, reason: 'user_turn_rewrite' });
      this.replace('tree_items', item, { activeVersion: version, userProtected: true, producerRole: 'user', producerJobId: null, validation: 'unverified' });
      for (const exposure of this.repo.list('tree_exposures', row => !row.revoked && row.itemVersions.some(ref => ref.itemId === item.id)))
        this.replace('tree_exposures', exposure, { revoked: true, invalidationReason: 'user_turn_rewrite' });
      return { itemId: item.id, version, lifecycle: 'active' };
    });
  }
  markLearningChange(command) {
    return this.repo.command('markLearnedItemChange', command, this.actor(['learning']), () => {
      const input = command.input;
      shape(input, ['itemId', 'version', 'mark', 'content', 'sourceRefs'], ['learningExample']);
      const item = this.#writableItem(input.itemId);
      this.scoped(item.nodeId); this.repo.requireExpected(command, 'tree_items', item.id);
      if (item.lifecycle !== 'active' || item.stale || item.activeVersion !== input.version) fail('VERSION_CONFLICT', 'Target version is no longer current');
      if (item.userProtected) fail('USER_PROTECTED', 'Learning cannot replace protected content');
      const refs = this.refs(input.sourceRefs, { user: true });
      const mark = oneOf(input.mark, ['invalid', 'changed'], 'change status');
      text(input.content, 'updated content', 2000);
      const replacementId = item.kind === 'method' ? null : this.#newItem(item.kind, item.nodeId, input.content, refs, 'user_expressed', { learningExample: this.#learningExample(input) });
      if (replacementId) {
        const replacement = this.item(replacementId);
        this.replace('tree_items', replacement, { producerRole: 'learning', producerJobId: this.context().actor.id });
      }
      const noted = this.replace('tree_items', item, { replacedBy: replacementId, correctionText: input.content, correctionSourceRefs: refs });
      this.#withdraw(noted, 'learning_' + mark, mark);
      return { itemId: item.id, lifecycle: mark, replacementId };
    });
  }
  // Use the original command type for roles with the earlier prompt contract,
  // including replay of their already-recorded receipts.
  commitLegacyProposal(command) {
    return this.#commitProposal(command, true);
  }
  #commitProposal(command, legacy) {
    return this.repo.command(legacy ? 'commitProposal' : 'commitItemProposal', command, this.actor(['learning', 'consolidation', 'verification']), () => {
      const input = command.input, partitions = ['understandings', 'methods', 'supplements'];
      if (legacy) shape(input, ['nodeId', ...partitions], ['revisions', 'developments']);
      else shape(input, ['nodeId'], [...partitions, 'facts', 'revisions', 'developments']);
      const { nodeId } = input; this.node(nodeId); this.scoped(nodeId);
      const result = {};
      const handlers = [
        ['understandings', 20, p => this.#textItem('understanding', p, nodeId)],
        ['methods', 10, p => this.#method(p, nodeId, { legacy })],
      ];
      if (!legacy) handlers.unshift(['facts', 20, p => this.#textItem('fact', p, nodeId)]);
      if (Object.hasOwn(input, 'supplements')) handlers.push(['supplements', 10, () => fail('READ_ONLY_ITEM', 'Historical supplements cannot be created')]);
      if (Object.hasOwn(input, 'developments')) handlers.push(['developments', 2, p => this.#develop(p, nodeId, command)]);
      for (const [partition, limit, apply] of handlers) {
        try {
          result[partition] = this.repo.transaction(() => {
            const proposals = Object.hasOwn(input, partition) ? input[partition] : [];
            const ids = array(proposals, partition, limit).map(apply);
            if (partition === 'understandings') for (const revision of array(input.revisions ?? [], 'revisions', 20)) this.#correctVersion(revision, ids, nodeId, command);
            return { status: 'applied', itemIds: ids };
          });
        } catch (error) {
          if (!error.code || ['SQLITE_BUSY', 'REVISION_CONFLICT'].includes(error.code)) throw error;
          result[partition] = { status: 'rejected', code: error.code, reason: error.message };
        }
      }
      return result;
    });
  }
  #correctVersion(revision, replacements, nodeId, command) {
    shape(revision, ['targetId', 'targetVersion', 'mark', 'replacedByIndex', 'sourceRefs']); oneOf(revision.mark, ['changed', 'invalid'], 'mark'); integer(revision.replacedByIndex, 'replacement index', 0, replacements.length - 1);
    const item = this.item(revision.targetId); this.repo.requireExpected(command, 'tree_items', item.id);
    if (item.kind !== 'understanding') fail('UNDERSTANDING_REQUIRED', 'Understanding corrections cannot rewrite a method bundle');
    if (item.lifecycle === 'subsumed') fail('VERSION_CONFLICT', 'A subsumed item must be restored before correction');
    if (item.activeVersion !== revision.targetVersion) fail('VERSION_CONFLICT', 'Target version changed'); this.refs(revision.sourceRefs, { user: true });
    // The learning adapter validates exact current-user evidence and binds each
    // classified correction to this item. Domain proposals cannot grant it.
    const correction = this.context().corrections?.[item.id] ?? this.context().correction;
    if (!correction || !correction.itemIds?.includes(item.id) || revision.sourceRefs.some(r => !correction.sourceRefs?.some(s => canonicalJson(r) === canonicalJson(s)))) fail('CORRECTION_REQUIRED', 'No trusted current-user correction for this item');
    if (item.nodeId !== nodeId && !correction.global) fail('LOCAL_EXCEPTION', 'A local exception cannot invalidate an ancestor item');
    if (item.nodeId !== nodeId) {
      const replacement = this.item(replacements[revision.replacedByIndex]);
      this.replace('tree_items', replacement, { nodeId: item.nodeId, originChain: [...new Set([...replacement.originChain, item.nodeId])] });
    }
    this.replace('tree_items', item, { lifecycle: revision.mark, replacedBy: replacements[revision.replacedByIndex], correctionSourceRefs: revision.sourceRefs });
  }
  // Carry an existing understanding forward as its next version. The old
  // version stays readable; the basis records what moved it this turn.
  #develop(development, nodeId, command) {
    shape(development, ['targetId', 'targetVersion', 'content', 'source', 'basis', 'sourceRefs']); text(development.content, 'content', 2000); text(development.basis, 'basis', 200);
    oneOf(development.source, ['user_expressed', 'assistant_inferred'], 'source');
    const item = this.item(development.targetId); this.repo.requireExpected(command, 'tree_items', item.id);
    if (item.kind !== 'understanding') fail('UNDERSTANDING_REQUIRED', 'Only an understanding can be developed');
    if (item.lifecycle !== 'active' || item.activeVersion !== development.targetVersion) fail('VERSION_CONFLICT', 'Target version changed');
    if (item.userProtected) fail('USER_PROTECTED', 'User-protected content is not revised automatically');
    if (!this.repo.ancestors(nodeId).some(n => n.id === item.nodeId)) fail('OUT_OF_SCOPE', 'Only an understanding in this goal or its ancestors can be developed');
    const refs = this.refs(development.sourceRefs, { user: development.source === 'user_expressed' }), old = this.version(item.id, item.activeVersion), version = old.version + 1;
    const sourceKind = old.sourceKind === 'unknown' || old.sourceKind === development.source ? development.source : 'assistant_inferred';
    this.repo.save('tree_item_versions', { id: versionId(item.id, version), itemId: item.id, version, content: development.content, sourceKind,
      sourceRefs: [...new Map([...old.sourceRefs, ...refs].map(ref => [canonicalJson(ref), ref])).values()], developedRefs: refs, basis: development.basis, supersedes: old.version, reason: 'developed' });
    this.replace('tree_items', item, { activeVersion: version, validation: 'unverified' }); return item.id;
  }
  #copyBundle(item, from, to, updates = {}) {
    if (item.kind === 'method') {
      const bundle = this.repo.get('tree_methods', methodId(item.id, from)); if (!bundle) fail('BUNDLE_MISSING', 'Method version missing');
      const hooks = bundle.hooks.map(ref => {
        const old = this.repo.get('tree_hooks', digest(['hook_version', ref.id, ref.version]));
        if (!old) fail('BUNDLE_MISSING', 'Hook missing'); this.replace('tree_hooks', old, { enabled: false });
        this.repo.save('tree_hooks', { ...old, id: digest(['hook_version', ref.id, to]), version: to, scopeNodeId: item.nodeId, enabled: !old.manuallyDisabled }); return { id: ref.id, version: to };
      });
      this.repo.save('tree_methods', { ...bundle, ...updates, id: methodId(item.id, to), version: to, hooks });
    }
  }
  activateDraft(command) {
    return this.repo.command('activateDraft', command, this.actor([]), () => {
      if (this.context().actor.kind !== 'program') fail('FORBIDDEN', 'Only the artifact broker may activate a finished draft');
      shape(command.input, ['itemId', 'version', 'artifactIds']); const item = this.#writableItem(command.input.itemId); this.repo.requireExpected(command, 'tree_items', item.id);
      if (item.lifecycle !== 'draft' || item.draftVersion !== command.input.version) fail('VERSION_CONFLICT', 'Draft changed');
      const bundle = this.repo.get('tree_methods', methodId(item.id, item.draftVersion));
      const artifacts = array(command.input.artifactIds, 'artifacts', 8).map(id => this.repo.get('tree_script_artifacts', id));
      if (artifacts.length !== bundle.pendingScriptRequests.length || new Set(command.input.artifactIds).size !== artifacts.length) fail('BUNDLE_INCOMPLETE', 'Every requested script must be ready exactly once');
      for (const artifact of artifacts) if (!artifact || artifact.methodId !== item.id || artifact.activationState !== 'ready' || artifact.language !== 'node-esm' || !this.context().verifiedArtifacts?.some(v => v.id === artifact.id && v.revision === artifact.revision && v.filesHash === digest(artifact.files))) fail('ARTIFACT_UNVERIFIED', 'Broker must verify current artifact bytes before submitting activation');
      const version = item.draftVersion + 1, old = this.version(item.id, item.draftVersion);
      this.repo.save('tree_item_versions', { ...old, id: versionId(item.id, version), version, reason: 'all_scripts_ready', supersedes: old.version, bundleHash: digest(artifacts.map(a => a.files)) });
      this.#copyBundle(item, item.draftVersion, version, { scripts: [...bundle.scripts, ...artifacts.map(a => ({ id: a.scriptId, version: a.version, hash: digest(a.files) }))], pendingScriptRequests: [] });
      this.replace('tree_items', item, { lifecycle: 'active', activeVersion: version, draftVersion: null }); return { itemId: item.id, version };
    });
  }
  confirm(command) {
    return this.repo.command('confirmItem', command, this.actor([], true), () => {
      shape(command.input, ['itemId', 'version']); const item = this.#writableItem(command.input.itemId); this.repo.requireExpected(command, 'tree_items', item.id);
      if (item.lifecycle !== 'active' || item.activeVersion !== command.input.version) fail('VERSION_CONFLICT', 'Active version changed');
      const old = this.version(item.id, item.activeVersion), version = old.version + 1;
      this.repo.save('tree_item_versions', { ...old, id: versionId(item.id, version), version, sourceKind: 'user_expressed', confirmationRef: digest(['change', command.requestId]), supersedes: old.version, reason: 'trusted_user_confirmation' });
      this.#copyBundle(item, old.version, version); this.replace('tree_items', item, { activeVersion: version, userProtected: true, validation: 'supported' }); return { itemId: item.id, version };
    });
  }
  // Called only in the frozen applyInduction transaction, never by a public tool.
  writeInference({ jobId, nodeId, target, action, content, model, refs }) {
    const actor = this.actor(['consolidation']);
    if (actor.kind !== 'model' || actor.id !== jobId || this.context().scopePromotionJob !== jobId)
      fail('FORBIDDEN', 'Only the bound consolidation job may write a model');
    this.scoped(nodeId);
    const id = target?.id ?? randomUUID();
    if (target) {
      const old = this.item(id);
      if (old.userProtected || old.lifecycle !== 'active' || old.stale || old.nodeId !== nodeId ||
        old.revision !== target.revision || !this.version(id, old.activeVersion).model)
        fail('VERSION_CONFLICT', 'The inference is no longer editable');
      if (action === 'withdraw' || action === 'changed') {
        this.#withdraw(old, model.reason, action === 'changed' ? 'changed' : 'withdrawn');
        this.replace('tree_items', this.item(id), { correctionSourceRefs: refs, modelCorrection: model.reason });
        return id;
      }
      for (const exposure of this.repo.list('tree_exposures', e => !e.revoked && e.itemVersions.some(v => v.itemId === id)))
        this.replace('tree_exposures', exposure, { revoked: true, invalidationReason: 'model_revised' });
    }
    const version = (target?.activeVersion ?? 0) + 1;
    this.repo.save('tree_items', { ...(target ?? { id, kind: 'understanding', nodeId, draftVersion: null, lifecycle: 'active',
      userProtected: false, originNodeId: nodeId, originChain: [nodeId] }), activeVersion: version,
      validation: 'unverified', producerRole: 'consolidation', producerJobId: jobId }, target?.revision);
    this.repo.save('tree_item_versions', { id: versionId(id, version), itemId: id, version, content, model,
      sourceKind: 'assistant_inferred', sourceRefs: this.refs(refs), reason: action === 'create' ? 'modeled' : 'model_revised',
      ...(target ? { supersedes: target.activeVersion } : {}) });
    return id;
  }
  #disableExecution(item, reason) {
    for (const hook of this.repo.list('tree_hooks', h => h.methodId === item.id && h.enabled)) this.replace('tree_hooks', hook, { enabled: false });
    for (const run of this.repo.list('tree_script_runs', r => r.methodVersion?.itemId === item.id && !['succeeded', 'failed', 'revoked'].includes(r.state))) this.replace('tree_script_runs', run, { state: 'revoked', denial: reason });
  }
  #withdraw(item, reason, lifecycle = 'withdrawn') {
    this.#disableExecution(item, reason);
    for (const e of this.repo.list('tree_exposures', e => !e.revoked && e.itemVersions.some(v => v.itemId === item.id))) this.replace('tree_exposures', e, { revoked: true, invalidationReason: reason });
    this.replace('tree_items', item, { lifecycle, ...(item.subsumedBy ? { subsumedBy: null } : {}) });
  }
  withdraw(command) {
    return this.repo.command('withdrawItem', command, this.actor([], true), () => {
      shape(command.input, ['itemId', 'version', 'reason']); const item = this.#writableItem(command.input.itemId); this.repo.requireExpected(command, 'tree_items', item.id); text(command.input.reason, 'reason');
      if ((item.activeVersion ?? item.draftVersion) !== command.input.version) fail('VERSION_CONFLICT', 'Item version changed'); this.#withdraw(item, command.input.reason); return { itemId: item.id, lifecycle: 'withdrawn' };
    });
  }
  #subsumptionItem(command, lifecycle) {
    const { itemId, version, sourceRefs } = command.input;
    const item = this.#writableItem(text(itemId, 'itemId', 512));
    this.repo.requireExpected(command, 'tree_items', item.id);
    this.scoped(item.nodeId);
    if (item.lifecycle !== lifecycle || item.activeVersion !== integer(version, 'version') || item.stale) fail('VERSION_CONFLICT', 'Item lifecycle, version or source assignment changed');
    if (item.userProtected && this.context().actor.kind !== 'user') fail('USER_PROTECTED', 'Only the user can change protected content');
    this.refs(sourceRefs);
    this.refs(this.version(item.id, version).sourceRefs);
    return item;
  }
  subsume(command) {
    return this.repo.command('subsumeItem', command, this.actor(['consolidation']), () => {
      shape(command.input, ['itemId', 'version', 'subsumedBy', 'sourceRefs']);
      const item = this.#subsumptionItem(command, 'active');
      const target = this.#writableItem(text(command.input.subsumedBy, 'subsumedBy', 512));
      this.repo.requireExpected(command, 'tree_items', target.id);
      this.scoped(target.nodeId);
      if (target.id === item.id || target.lifecycle !== 'active' || target.stale) fail('SUBSUMPTION_TARGET', 'Subsumption requires a different current active item');
      this.refs(this.version(target.id, target.activeVersion).sourceRefs);
      this.replace('tree_items', item, { lifecycle: 'subsumed', subsumedBy: target.id });
      return { itemId: item.id, version: item.activeVersion, lifecycle: 'subsumed', subsumedBy: target.id };
    });
  }
  mergeDuplicate(command) {
    return this.repo.command('mergeDuplicateItem', command, this.actor(['consolidation']), () => {
      const { keepId, nodeId } = command.input;
      shape(command.input, ['itemId', 'version', 'keepId', 'nodeId', 'sourceRefs']);
      const duplicate = this.#subsumptionItem(command, 'active');
      const keep = this.#writableItem(keepId);
      this.repo.requireExpected(command, 'tree_items', keep.id);
      this.scoped(keep.nodeId);
      this.scoped(nodeId);
      if (keep.id === duplicate.id || keep.kind !== duplicate.kind || keep.lifecycle !== 'active' || keep.stale)
        fail('INDUCTION_MERGE', 'Duplicate requires a different current item of the same kind');
      this.refs(this.version(keep.id, keep.activeVersion).sourceRefs);
      if (![keep.nodeId, duplicate.nodeId].every(id => this.repo.ancestors(id).some(node => node.id === nodeId)))
        fail('OUT_OF_SCOPE', 'Duplicate items must merge into a common goal');
      if (keep.nodeId !== nodeId) {
        if (keep.userProtected) fail('USER_PROTECTED', 'A merge cannot move a protected item');
        this.replace('tree_items', keep, { nodeId, validation: 'unverified',
          originChain: [...new Set([...(keep.originChain ?? [keep.originNodeId]), nodeId])] });
        for (const hook of this.repo.list('tree_hooks', hook => hook.methodId === keep.id && hook.enabled))
          this.replace('tree_hooks', hook, { scopeNodeId: nodeId });
      }
      this.#disableExecution(duplicate, 'merged_into_version');
      const mergedInto = { itemId: keep.id, version: keep.activeVersion };
      this.replace('tree_items', duplicate, { lifecycle: 'withdrawn', mergedInto });
      return { itemId: duplicate.id, mergedInto, nodeId };
    });
  }
  restore(command) {
    return this.repo.command('restoreSubsumedItem', command, this.actor(['learning', 'verification']), () => {
      shape(command.input, ['itemId', 'version', 'sourceRefs']);
      const item = this.#subsumptionItem(command, 'subsumed');
      this.replace('tree_items', item, { lifecycle: 'active', subsumedBy: null });
      return { itemId: item.id, version: item.activeVersion, lifecycle: 'active', subsumedBy: null };
    });
  }
  recheckSources(command) {
    return this.repo.command('recheckItemSources', command, this.actor(['verification']), () => {
      const input = command.input, authority = this.context().sourceRecheck;
      shape(input, ['itemId', 'version', 'operation', 'reason', 'sourceRefs'], ['replacement']);
      oneOf(input.operation, ['support', 'rewrite', 'withdraw', 'probe'], 'source review operation'); text(input.reason, 'reason');
      const job = authority && this.repo.get('tree_jobs', authority.jobId), exposure = authority && this.repo.get('tree_exposures', authority.exposureId);
      const invocation = exposure && this.repo.get('tree_invocations', exposure.invocationId);
      if (!job || job.role !== 'verification' || job.status !== 'validated' || job.input.sourceRecheck?.itemId !== input.itemId || job.input.sourceRecheck?.itemVersion !== input.version ||
          this.context().actor.id !== job.id || exposure?.kind !== 'source_recheck' || exposure.role !== 'verification' || exposure.revoked || exposure.inputHash !== job.inputHash ||
          invocation?.jobId !== job.id || invocation.state !== 'result_received' || invocation.inputHash !== job.inputHash) fail('RECHECK_AUTHORITY', 'An actual validated source-review owner is required');
      const item = this.#writableItem(input.itemId); this.repo.requireExpected(command, 'tree_items', item.id); this.scoped(item.nodeId);
      if (item.lifecycle !== 'active' || !item.stale || item.staleReason !== 'assignment_corrected' || item.activeVersion !== input.version) fail('VERSION_CONFLICT', 'Source-review target changed');
      if (item.userProtected && input.operation !== 'probe') fail('USER_PROTECTED', 'Protected source conflicts require owner review');
      const refs = this.refs(input.sourceRefs), allowed = new Set(job.input.sources.map(s => canonicalJson(s.ref)));
      if (refs.some(ref => !allowed.has(canonicalJson(ref)))) fail('RECHECK_SOURCE', 'Only still-assigned frozen evidence may support this version');
      const review = { jobId: job.id, intentId: job.input.sourceRecheck.intentId, exposureId: exposure.id, version: input.version,
        operation: input.operation, reason: input.reason, sourceRefs: refs, status: input.operation === 'probe' ? 'needs_evidence' : 'resolved' };
      if (input.operation === 'probe') {
        this.replace('tree_items', item, { sourceReview: review, probe: { what: input.reason, evidenceRefs: refs, version: item.activeVersion, windowId: job.input.window.id } });
        return { itemId: item.id, status: 'needs_evidence', active: false };
      }
      if (input.operation === 'withdraw') {
        this.#withdraw(item, 'assignment_source_review');
        this.replace('tree_items', this.item(item.id), { sourceReview: review, stale: false, staleReason: null });
        return { itemId: item.id, status: 'withdrawn', active: false };
      }
      const old = this.version(item.id, item.activeVersion), next = old.version + 1;
      let content = old.content;
      if (input.operation === 'rewrite') {
        if (item.kind === 'method') {
          const proposal = input.replacement;
          shape(proposal, [...METHOD_FIELDS, 'expectedEffect']);
          if (proposal.kind !== old.content.kind || canonicalJson(proposal.hooks) !== canonicalJson(old.content.hooks) || proposal.scriptRequests.length || this.repo.get('tree_methods', methodId(item.id, old.version)).scripts.length) fail('RECHECK_COMPONENT', 'Source recheck cannot create or silently change executable components');
          if (proposal.short === null && proposal.long === null) fail('TEXT_REQUIRED', 'A method requires text');
          if (proposal.short !== null) validateShort(proposal.short); if (proposal.long !== null) validateLong(proposal.long);
          validateExpectation(proposal.expectedEffect, !old.content.servesItemId);
          content = { ...proposal, ...linkedFields(old.content) };
        } else { text(input.replacement, 'replacement', 2000); content = input.replacement; }
      }
      if (item.kind === 'method') content = { ...content, sourceRefs: refs };
      const sourceKind = input.operation === 'support' ? old.sourceKind : 'assistant_inferred';
      if (sourceKind === 'user_expressed') this.refs(refs, { user: true });
      this.repo.save('tree_item_versions', { id: versionId(item.id, next), itemId: item.id, version: next, content, sourceKind, sourceRefs: refs, supersedes: old.version, reason: 'assignment_source_review' });
      this.#copyBundle(item, old.version, next, item.kind === 'method' ? { short: content.short, long: content.long, expectation: content.expectedEffect ?? null, evaluation: { status: 'unverified', windowId: null, evidenceIds: [] } } : {});
      this.replace('tree_items', item, { activeVersion: next, stale: false, staleReason: null, validation: 'unverified', sourceReview: review });
      for (const e of this.repo.list('tree_exposures', e => !e.revoked && e.itemVersions.some(v => v.itemId === item.id))) this.replace('tree_exposures', e, { revoked: true, invalidationReason: 'assignment_source_review' });
      return { itemId: item.id, version: next, status: 'resolved', active: true };
    });
  }
  review(command) {
    return this.repo.command('reviewItem', command, this.actor(['verification', 'consolidation']), () => {
      const input = command.input; shape(input, ['itemId', 'version', 'exposureId', 'operation', 'reason', 'sourceRefs', 'windowId', 'opportunityRefs'], ['toNodeId', 'replacement', 'result', 'mergeTargetId', 'mergeTargetVersion']);
      oneOf(input.operation, ['support', 'rewrite', 'mark_invalid', 'mark_changed', 'move', 'merge', 'promote', 'demote', 'withdraw', 'harden'], 'operation'); text(input.reason, 'reason'); text(input.windowId, 'windowId', 512);
      const item = this.#writableItem(input.itemId); this.repo.requireExpected(command, 'tree_items', item.id);
      if (item.lifecycle !== 'active' || item.activeVersion !== input.version) fail('VERSION_CONFLICT', 'Target is no longer active');
      // A verification transaction may change several items from the same
      // actual exposure. Its trusted adapter validates every snapshot before
      // any mutation and supplies those exact snapshots for this transaction.
      // A scope promotion instead binds the frozen job's validated judgment,
      // without pretending the item was exposed to the main model.
      // No command/model field can provide this authority.
      const reviewContext = this.context(), exposure = input.exposureId
        ? reviewContext.reviewExposure?.(input.exposureId) ?? this.repo.get('tree_exposures', input.exposureId) : null;
      const reflection = reviewContext.reflectionJob && this.repo.get('tree_jobs', reviewContext.reflectionJob);
      const promotion = reviewContext.scopePromotionJob && this.repo.get('tree_jobs', reviewContext.scopePromotionJob);
      if (reviewContext.scopePromotionJob) {
        const check = promotion?.input?.scopeCheck, old = this.version(item.id, item.activeVersion);
        const frozen = promotion?.input?.knownItems.find(row => row.id === item.id);
        if (reviewContext.actor.kind !== 'model' || reviewContext.actor.role !== 'consolidation' ||
            promotion?.id !== reviewContext.actor.id || promotion?.status !== 'validated' ||
            promotion.input.outputProtocol !== INDUCTION_PROTOCOL || !check || !check.itemIds.includes(item.id) ||
            !['node_leave', 'node_complete'].includes(promotion.trigger.reason) ||
            frozen?.version !== item.activeVersion || frozen.nodeId !== item.nodeId ||
            input.operation !== 'promote' || input.windowId !== promotion.id || input.exposureId !== null ||
            input.opportunityRefs?.length !== 0 || !isScopePromotionCandidate(item, old, check.nodeId) ||
            input.toNodeId !== check.parentId || this.node(item.nodeId).parentId !== input.toNodeId ||
            canonicalJson(input.sourceRefs) !== canonicalJson(old.sourceRefs) ||
            !promotion.validatedResult.scope.some(row => row.itemId === item.id && row.promote &&
              row.reason === input.reason && row.content === (input.replacement ?? null)))
          fail('INDUCTION_SCOPE_AUTHORITY', 'Promotion requires a validated decision for this item and its immediate parent');
        this.scoped(item.nodeId); this.scoped(input.toNodeId);
      } else if (reviewContext.reflectionJob) {
        const candidate = reflection?.input?.catalog?.find(row => row.id === item.id);
        if (reviewContext.actor.role !== 'verification' || reflection?.id !== reviewContext.actor.id ||
            reflection?.status !== 'validated' || reflection?.input?.outputProtocol !== REFLECTION_PROTOCOL ||
            input.windowId !== reflection.id || candidate?.version !== input.version || candidate.nodeId !== item.nodeId ||
            !['rewrite', 'move', 'harden', 'withdraw', 'mark_changed'].includes(input.operation))
          fail('REFLECTION_AUTHORITY', 'Review requires one validated reflection binding this candidate and version');
        const frozenRefs = new Set(reflection.input.sources.map(source => canonicalJson(source.ref)));
        this.refs(input.sourceRefs);
        if (input.sourceRefs.some(ref => !frozenRefs.has(canonicalJson(ref)))) fail('REFLECTION_SOURCE', 'Review evidence must come from this reflection');
        this.scoped(item.nodeId);
      } else if (!exposure || exposure.kind === 'source_recheck' || exposure.revoked ||
          !exposure.itemVersions.some(v => v.itemId === item.id && v.version === input.version)) {
        fail('EXPOSURE_REQUIRED', 'Review must bind an actual exposure of this version');
      }
      this.refs(input.sourceRefs); this.refs(input.opportunityRefs, { required: false });
      if (item.userProtected && reviewContext.actor.kind !== 'user' && input.operation !== 'support') fail('USER_PROTECTED', 'A model cannot modify protected content');
      if (!reflection && !promotion && reviewContext.actor.kind === 'model' && !exposure.nodeIds.some(id => (reviewContext.nodeIds ?? []).includes(id))) fail('OUT_OF_SCOPE', 'Exposure is outside reviewer scope');
      const allowedDestinations = reflection?.input.allowedIds.nodeIds ?? promotion?.input.allowedIds.nodeIds ?? exposure.nodeIds;
      const result = input.opportunityRefs.length ? oneOf(input.result ?? 'unclear', ['met', 'not_met', 'unclear'], 'verification result') : 'unclear';
      const reviewId = digest(['review', item.id, input.version, input.windowId]);
      if ((item.reviews ?? []).some(r => r.id === reviewId)) return { itemId: item.id, duplicateWindow: true };
      const review = { id: reviewId, version: input.version, windowId: input.windowId, operation: input.operation, result, sourceRefs: input.sourceRefs, opportunityRefs: input.opportunityRefs, exposureId: exposure?.id ?? null, ...(reflection ? { reflectionJobId: reflection.id } : {}), reason: input.reason };
      let updates = { reviews: [...(item.reviews ?? []), review] };
      if (input.operation === 'support') {
        const supportingNodes = new Set(); const observedSources = new Set();
        for (const r of updates.reviews.filter(r => r.version === item.activeVersion && r.result === result && result !== 'unclear')) {
          const uniqueEvidence = r.opportunityRefs.some(ref => !observedSources.has(canonicalJson(ref)));
          r.opportunityRefs.forEach(ref => observedSources.add(canonicalJson(ref)));
          const nodes = this.repo.get('tree_exposures', r.exposureId)?.nodeIds ?? [];
          // One observation assigned to multiple nodes is still one observation;
          // without a per-source node mapping it cannot prove independent support.
          if (uniqueEvidence && nodes.length === 1) supportingNodes.add(nodes[0]);
        }
        const ancestorItem = item.nodeId === this.repo.rootId() || exposure.nodeIds.some(id => id !== item.nodeId);
        const supported = this.context().actor.kind === 'user' || !ancestorItem || supportingNodes.size >= 2;
        updates.validation = result === 'met' ? supported ? 'supported' : 'unverified' : result === 'not_met' ? supported ? 'refuted' : item.validation : item.validation;
      }
      else if (['mark_invalid', 'mark_changed'].includes(input.operation)) updates.lifecycle = input.operation === 'mark_invalid' ? 'invalid' : 'changed';
      else if (['move', 'promote', 'demote'].includes(input.operation)) {
        this.node(input.toNodeId); const ancestors = this.repo.ancestors(item.nodeId).map(n => n.id), chain = item.originChain ?? [item.originNodeId];
        if (input.operation === 'promote' && (input.toNodeId === item.nodeId || !ancestors.includes(input.toNodeId))) fail('INVALID_PROMOTION', 'Promotion is restricted to ancestors');
        if (input.operation === 'demote' && (input.toNodeId === item.nodeId || !chain.includes(input.toNodeId) || !this.repo.ancestors(input.toNodeId).some(n => n.id === item.nodeId))) fail('INVALID_DEMOTION', 'Demotion requires a recorded origin below current scope');
        if (input.operation === 'move' && !allowedDestinations.includes(input.toNodeId)) fail('OUT_OF_SCOPE', 'Move requires evidence in its target scope');
        updates = { ...updates, nodeId: input.toNodeId, validation: 'unverified', originChain: [...new Set([...chain, input.toNodeId])] };
        if (promotion) {
          updates.promotionReason = input.reason;
          updates.scopePromotion = { fromNodeId: item.nodeId, toNodeId: input.toNodeId };
          if (input.replacement !== undefined) {
            if (item.kind !== 'understanding') fail('INDUCTION_SCOPE_REWRITE', 'Only an understanding can be rewritten during promotion');
            text(input.replacement, 'replacement', 2000);
            if (input.replacement !== this.version(item.id, item.activeVersion).content) {
              const version = item.activeVersion + 1;
              this.repo.save('tree_item_versions', { id: versionId(item.id, version), itemId: item.id, version,
                content: input.replacement, sourceKind: 'assistant_inferred', sourceRefs: input.sourceRefs,
                supersedes: item.activeVersion, reason: input.reason });
              updates.activeVersion = version;
            }
          }
        }
        for (const h of this.repo.list('tree_hooks', h => h.methodId === item.id &&
          (h.enabled || h.version === item.activeVersion)))
          this.replace('tree_hooks', h, { scopeNodeId: input.toNodeId });
      } else if (['rewrite', 'harden', 'merge'].includes(input.operation)) {
        let merged = null;
        if (input.operation === 'merge') {
          merged = this.item(input.mergeTargetId); this.repo.requireExpected(command, 'tree_items', merged.id);
          if (merged.id === item.id || merged.activeVersion !== input.mergeTargetVersion || merged.kind !== item.kind || merged.nodeId !== item.nodeId || merged.lifecycle !== 'active' || !exposure.itemVersions.some(v => v.itemId === merged.id && v.version === merged.activeVersion)) fail('MERGE_CONFLICT', 'Merge requires two current exposed versions of the same kind and scope');
          if (merged.userProtected && this.context().actor.kind !== 'user') fail('USER_PROTECTED', 'Merge cannot consume protected content');
        }
        const version = item.activeVersion + 1, old = this.version(item.id, item.activeVersion);
        const refs = [...new Map([...old.sourceRefs, ...(merged ? this.version(merged.id, merged.activeVersion).sourceRefs : []), ...input.sourceRefs].map(ref => [canonicalJson(ref), ref])).values()];
        if (item.kind === 'method') {
          const previous = this.repo.get('tree_methods', methodId(item.id, item.activeVersion));
          const disabled = reflection ? previous.hooks.filter(ref =>
            this.repo.get('tree_hooks', digest(['hook_version', ref.id, ref.version]))?.manuallyDisabled) : [];
          const link = reflection ? { ...linkedFields(old.content), ...linkedFields(input.replacement) } : linkedFields(old.content);
          this.#method({ ...input.replacement, ...link, sourceRefs: refs }, item.nodeId, { legacy: !link.servesItemId, previous: item });
          for (const ref of disabled) {
            const hook = this.repo.get('tree_hooks', digest(['hook_version', ref.id, version]));
            if (hook) this.replace('tree_hooks', hook, { enabled: false, manuallyDisabled: true });
          }
        } else {
          if (input.operation === 'harden') fail('METHOD_REQUIRED', 'Only methods can be hardened');
          text(input.replacement, 'replacement', 2000);
          this.repo.save('tree_item_versions', { id: versionId(item.id, version), itemId: item.id, version, content: input.replacement, sourceKind: 'assistant_inferred', sourceRefs: refs, supersedes: old.version, reason: input.reason });
          updates.activeVersion = version; updates.validation = 'unverified';
        }
        if (merged) { this.#withdraw(merged, 'merged_into_version'); this.replace('tree_items', this.item(merged.id), { mergedInto: { itemId: item.id, version } }); }
      }
      const updated = this.replace('tree_items', this.item(item.id), updates);
      if (['withdraw', 'mark_invalid', 'mark_changed'].includes(input.operation)) this.#withdraw(updated, input.reason, input.operation === 'withdraw' ? 'withdrawn' : updates.lifecycle);
      if (input.operation !== 'support') for (const e of this.repo.list('tree_exposures', e => !e.revoked && e.itemVersions.some(v => v.itemId === item.id))) this.replace('tree_exposures', e, { revoked: true, invalidationReason: 'item_reviewed' });
      const unclear = new Set();
      for (const r of [...updates.reviews].reverse().filter(r => r.version === input.version)) { if (r.result !== 'unclear') break; unclear.add(r.windowId); }
      const unclearWindows = unclear.size;
      return { itemId: item.id, result, unclearWindows, needsReflection: unclearWindows >= 3 };
    });
  }
}

export class ReportService extends DomainService {
  preview(reportId, { includeEvidence = false } = {}) {
    this.actor([], true); const report = this.repo.get('tree_reports', reportId); if (!report) fail('REPORT_NOT_FOUND', 'Local report not found');
    const safeText = value => String(value).replace(/(?:\/[\w.\-\p{L}]+){2,}/gu, '[路径已隐藏]').replace(/[“「"]([^”」"]*)[”」"]/gu, '[原话已隐藏]');
    // Default export omits the original problem/evidence fields altogether:
    // unmarked free text cannot be reliably distinguished from a raw quote.
    return { reportId, revision: report.revision, category: safeText(report.category), step: safeText(report.step), problem: includeEvidence ? report.problem : '[原始问题描述已隐藏；可选择附证据]', whyUniversal: includeEvidence ? report.whyUniversal : '[详细诊断已隐藏]', suggestedFix: includeEvidence ? report.suggestedFix : '[详细建议已隐藏]', evidenceRefs: includeEvidence ? report.evidenceRefs : [], ...(includeEvidence && report.reviewOutput ? { reviewOutput: report.reviewOutput } : {}), status: report.status, includesEvidence: includeEvidence };
  }
  export(command) {
    return this.repo.command('exportReport', command, this.actor([], true), () => {
      shape(command.input, ['reportId', 'includeEvidence', 'previewHash']); if (typeof command.input.includeEvidence !== 'boolean') fail('INVALID_FIELD', 'Evidence choice must be boolean');
      const report = this.repo.get('tree_reports', command.input.reportId); if (!report) fail('REPORT_NOT_FOUND', 'Report missing'); this.repo.requireExpected(command, 'tree_reports', report.id);
      const preview = this.preview(report.id, command.input); if (digest(preview) !== command.input.previewHash) fail('PREVIEW_CHANGED', 'Preview changed before export');
      this.replace('tree_reports', report, { exportAudit: [...report.exportAudit, { requestId: command.requestId, at: this.repo.now(), includeEvidence: command.input.includeEvidence, contentHash: digest(preview) }] }); return { content: preview };
    });
  }
}
