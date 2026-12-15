import { array, canonicalJson, digest, fail, oneOf, shape, sourceRefs, text, recordedItemReads } from './contracts.mjs';
import { ASSESSMENTS, LANGUAGE_LABEL_IDS, MEASUREMENT_LABELS, MEASUREMENT_SIGNAL_FORMAT } from './measurement-signals.mjs';
import { recordKey } from './repository.mjs';
import { SignalService } from './tree.mjs';

export function signalPolarity(category) {
  const label = Object.hasOwn(MEASUREMENT_LABELS, category) && MEASUREMENT_LABELS[category];
  if (label) return label.polarity === 'positive' ? 'strong' : label.polarity;
  return category === 'proceeded' ? 'weak' : ['approved', 'adopted_proposal', 'confirmed_inference'].includes(category) ? 'strong' : 'negative';
}
const program = { kind: 'program', id: 'tree-signal-evidence' };
const unique = values => [...new Map(values.map(v => [canonicalJson(v), v])).values()];
export function evidenceResolver(repo, nativeResolve) {
  return ref => {
    // Native evidence needs no tree metadata. UI references still require the exact current root.
    const id = ref.sessionId;
    if (typeof id !== 'string' || !id.startsWith('arcfold-ui:') || id !== 'arcfold-ui:' + repo.rootId()) return nativeResolve(ref);
    const event = repo.list('tree_change_events', e => e.ordinal === ref.seq)[0];
    if (!event || event.actor.kind !== 'user' || digest(event) !== ref.sha256) return null;
    const receipt = repo.get('tree_receipts', event.receiptId);
    return { id: digest(['ui-source', ref]), role: 'user', origin: 'ui', text: canonicalJson({ operation: event.commandType, entityIds: event.entityIds, result: receipt.result }), ref, sha256: ref.sha256 };
  };
}
export function mainExposureInvocation(repo, exposure) {
  const invocation = repo.get('tree_invocations', exposure.invocationId) ?? repo.list('tree_invocations', i => i.ledgerRequestId === exposure.invocationId)[0];
  return invocation?.role === 'main' && invocation.nativeSessionId === exposure.modelSessionId ? invocation : null;
}

export function mainTurnExposures(repo, turn) {
  // Revocation prevents future reuse. A completed request still proves its
  // original input even when the goal or item moved afterwards.
  return repo.list('tree_exposures', exposure => exposure.role === 'main' && exposure.modelSessionId === turn.sessionId)
    .map(exposure => ({ exposure, invocation: mainExposureInvocation(repo, exposure) }))
    .filter(({ invocation }) => invocation?.nativeTurn === turn.nativeTurn && invocation.state === 'result_received');
}

export function freezeSignalSubject(subject, envelope) {
  if (subject.kind !== 'source') return { kind: subject.kind, id: subject.id };
  const source = [...envelope.sources, ...(envelope.earlierSignalSources ?? [])].find(row => row.id === subject.id);
  if (!source || !source.text.includes(subject.quote)) fail('SIGNAL_SUBJECT', 'The signal subject must quote a frozen original');
  return { kind: 'source', ref: source.ref, quote: subject.quote };
}

/** Corrections replace an observation in derived views, never its audit row. */
export function effectiveSignals(repo, resolveSource = () => true) {
  const rows = repo.list('tree_signals', r => !Object.hasOwn(r, 'format')), byId = new Map(rows.map(r => [r.id, r]));
  const ordinals = new Map();
  // Only events that created a signal matter; a filtered list avoids parsing
  // every change event on each call (F56: 83 full reads during one startup).
  for (const event of repo.list('tree_change_events', e => e.entityIds.some(key => key.startsWith('tree_signals:')))) for (const [index, key] of event.entityIds.entries()) if (key.startsWith('tree_signals:') && event.beforeVersions[index] === 0) {
    const id = key.slice('tree_signals:'.length);
    if (byId.has(id)) ordinals.set(id, event.ordinal);
  }
  const root = row => { const seen = new Set(); while (row.correctionOf) { if (seen.has(row.id) || !byId.has(row.correctionOf)) fail('SIGNAL_HISTORY', 'Broken correction chain'); seen.add(row.id); row = byId.get(row.correctionOf); } return row.id; };
  const latest = new Map();
  for (const row of rows) { const key = root(row), old = latest.get(key); if (!old || (ordinals.get(row.id) ?? 0) > (ordinals.get(old.id) ?? 0)) latest.set(key, row); }
  return [...latest.values()].filter(r => r.sourceRefs.every(resolveSource));
}

/** One human message is one episode even when several nodes learn from it. */
export class EpisodeSignals {
  constructor({ repository, resolveSource, experience, readScope }) { Object.assign(this, { repo: repository, resolveSource, experience, readScope }); }
  recordCategories(categories, { job, requestId, onRejected = (_index, error) => { throw error; } }) {
    text(requestId, 'requestId', 512);
    if (job.role !== 'learning' || job.nodeIds?.length !== 1) fail('SIGNAL_SCOPE', 'Measurement signals require one learning goal');
    const [nodeId] = job.nodeIds, actor = { kind: 'model', id: job.id, role: job.role };
    const expected = {}, observations = [];
    for (const [index, selection] of array(categories, 'categories').entries()) {
      try {
        shape(selection, ['category', 'sourceId', 'turnId', 'subject']);
        const { category, sourceId, turnId } = selection;
        oneOf(category, LANGUAGE_LABEL_IDS, 'category');
        const source = job.input.turns.find(turn => turn.turnId === turnId)?.sources.find(row => row.id === sourceId);
        if (!source?.ref || source.role !== 'user' || source.origin !== 'user')
          fail('SIGNAL_USER_REQUIRED', 'The signal must cite a human message from the supplied turn');
        const turn = this.repo.get('tree_turns', turnId);
        if (turn?.status !== 'settled' || !turn.nodeIds.includes(nodeId)) fail('SIGNAL_SCOPE', 'The cited turn must be settled in this goal');
        if (source.ref.sessionId !== turn.sessionId || !turn.userSourceRefs.some(ref => canonicalJson(ref) === canonicalJson(source.ref)))
          fail('SIGNAL_USER_REQUIRED', 'The source must be an original human message in that turn');
        sourceRefs([source.ref], this.resolveSource, { user: true });
        const key = recordKey('tree_turns', turnId);
        if (!Object.hasOwn(job.inputRevisionSet ?? {}, key)) fail('EXPECTED_REQUIRED', 'The signal must cite a frozen turn revision');
        const subject = freezeSignalSubject(selection.subject, job.input);
        if (subject.kind === 'source' && !this.resolveSource(subject.ref)) fail('SIGNAL_SUBJECT', 'The original source is unavailable');
        const assessment = this.assessment(category, subject, turn);
        expected[key] = job.inputRevisionSet[key];
        observations.push({ category, turnId, ref: source.ref, subject, assessment });
      } catch (error) {
        if (!error.code) throw error;
        onRejected(index, error);
      }
    }
    if (!observations.length) return [];
    return this.repo.command('recordAssessmentSignals', {
      requestId: digest([requestId, 'assessment-signals']), expected,
      input: { nodeId, observations, sourceRefs: unique(observations.flatMap(o => o.subject.kind === 'source' ? [o.ref, o.subject.ref] : [o.ref])) },
    }, actor, () => {
      const node = this.repo.get('tree_nodes', nodeId);
      if (!node || node.deleted) fail('SIGNAL_SCOPE', 'The learning goal is unavailable');
      return { signals: observations.map(({ category, turnId, ref, subject, assessment }) => {
        const id = digest([MEASUREMENT_SIGNAL_FORMAT, category, nodeId, turnId, ref, subject]);
        if (this.repo.get('tree_signals', id)) return { signalId: id, duplicate: true };
        this.repo.save('tree_signals', { id, format: MEASUREMENT_SIGNAL_FORMAT, category, assessment, subject,
          polarity: MEASUREMENT_LABELS[category].polarity, sourceRefs: [ref], nodeId, turnId });
        return { signalId: id, duplicate: false };
      }) };
    }).result.signals;
  }
  assessment(category, subject, reactionTurn) {
    if (!['restatement', 'off_topic'].includes(category)) return MEASUREMENT_LABELS[category].assessments[0];
    // A reaction refers to the answer it follows, before the correction entered the request.
    const answerTurn = this.repo.list('tree_turns', row => row.sessionId === reactionTurn.sessionId &&
      row.status === 'settled' && row.nativeTurn < reactionTurn.nativeTurn).sort((a, b) => b.nativeTurn - a.nativeTurn)[0];
    const exposures = answerTurn ? mainTurnExposures(this.repo, answerTurn) : [];
    if (!exposures.length) fail('SIGNAL_EXPOSURE_REQUIRED', 'The original answer input was not captured');
    const presence = exposures.map(({ exposure, invocation }) => {
      if (subject.kind === 'item') {
        const full = (exposure.visibleItemVersions ?? exposure.itemVersions).filter(ref =>
          !(exposure.truncatedItemVersions ?? []).some(partial => canonicalJson(partial) === canonicalJson(ref)));
        return [...full, ...recordedItemReads(exposure)].some(ref => ref.itemId === subject.id);
      }
      if (subject.kind === 'source') {
        const source = this.resolveSource(subject.ref);
        const originals = invocation.inputOriginals;
        if (!source || !originals) return null;
        if (originals.fingerprints.includes(digest([subject.ref.messageId, source.content])) ||
            originals.embeddedSourceIds.includes(digest(['native-source', subject.ref]))) return true;
        return originals.incompleteHistory ? null : false;
      }
      if (exposure.nodeIds.includes(subject.id)) return true;
      if (exposure.backgroundNodeIds) return exposure.backgroundNodeIds.includes(subject.id);
      const main = this.repo.get('tree_jobs', invocation.jobId);
      const paths = main?.inputHash === invocation.inputHash && main.input?.scope?.ancestorPaths;
      if (!paths || !exposure.nodeIds.every(id => paths.some(path => path.at(-1) === id))) return null;
      return paths.some(path => exposure.nodeIds.includes(path.at(-1)) && path.includes(subject.id));
    });
    if (presence.includes(true)) return category === 'restatement' ? ASSESSMENTS.instruction : ASSESSMENTS.goal;
    if (presence.includes(null)) fail('SIGNAL_EXPOSURE_REQUIRED', 'The original input lacks enough evidence to classify this signal');
    return ASSESSMENTS.grounding;
  }
  recordLegacyCategories(categories, { job, requestId }) {
    const actor = { kind: 'model', id: job.id, role: job.role }, nodeIds = job.nodeIds;
    const signalService = new SignalService({ repository: this.repo, resolveSource: this.resolveSource, context: () => ({ actor, nodeIds }) });
    return this.repo.transaction(() => categories.map((category, index) => {
      const source = job.input.sources.find(s => s.id === category.sourceId);
      if (!source || source.role !== 'user' || source.origin !== 'user' || !job.input.currentTurn?.sourceIds.includes(source.id) || !this.resolveSource(source.ref)) fail('SIGNAL_USER_REQUIRED', 'Categories must refer to the current real human message');
      const turn = this.repo.list('tree_turns', t => t.status === 'settled' && t.userSourceRefs.some(r => digest(r) === digest(source.ref)))[0];
      if (!turn || !turn.nodeIds.some(id => nodeIds.includes(id))) fail('SIGNAL_SCOPE', 'Referenced message must belong to settled experience in this scope');
      const eventId = digest(['human-message', source.ref]), episodeId = digest(['episode', eventId]);
      const signal = signalService.record({ requestId: digest([requestId, 'category', index]), expected: {}, input: { eventId, subjectRefs: category.subjectIds,
        dimension: 'collaboration', subitem: category.category, category: category.category, polarity: signalPolarity(category.category), evidenceKind: 'language', sourceRefs: [source.ref], nodeIds: turn.nodeIds, confidence: 1 } }).result;
      this.repo.command('recordSignalEpisode', { requestId: digest([requestId, 'episode', index]), expected: {}, input: { episodeId, signalId: signal.signalId, note: category.note } }, actor, () => {
        const old = this.repo.get('tree_episodes', episodeId);
        const previous = this.repo.list('tree_turns', t => t.sessionId === turn.sessionId && t.nativeTurn < turn.nativeTurn && t.status === 'settled').sort((a, b) => b.nativeTurn - a.nativeTurn)[0];
        const beforeRefs = previous?.nodeIds.some(id => turn.nodeIds.includes(id)) ? this.experience.material(previous).sources.filter(s => s.role === 'assistant' && s.origin === 'model').map(s => s.ref) : [];
        const resolutionRefs = this.experience.material(turn).sources.filter(s => s.role === 'assistant' && s.origin === 'model').map(s => s.ref);
        this.repo.save('tree_episodes', { ...old, id: episodeId, eventId, turnId: turn.id, signalIds: [...new Set([...(old?.signalIds ?? []), signal.signalId])],
          beforeTurnId: previous?.id ?? null, beforeRefs, reactionRefs: [source.ref], resolutionRefs, nodeIds: turn.nodeIds, state: 'observed', start: old?.start ?? this.repo.now(), ordinal: old?.ordinal ?? this.repo.meta().lastEventOrdinal + 1,
          annotations: [...(old?.annotations ?? []), { jobId: job.id, category: category.category, note: category.note }] }, old?.revision ?? null);
        return { episodeId };
      });
      return { ...signal, episodeId };
    }));
  }
  episodes() { return this.readScope ? this.readScope.memo(this, () => this.readEpisodes()) : this.readEpisodes(); }
  readEpisodes() {
    const signals = effectiveSignals(this.repo, this.resolveSource);
    return this.repo.list('tree_episodes').map(e => {
      const turn = e.turnId && this.repo.get('tree_turns', e.turnId);
      const before = e.beforeTurnId && this.repo.get('tree_turns', e.beforeTurnId);
      // Preserve stored audit refs, but remove a preceding answer from derived
      // input when it no longer shares the corrected current assignment.
      const beforeRefs = turn && !before?.nodeIds.some(id => turn.nodeIds.includes(id)) ? [] : e.beforeRefs;
      return { ...e, beforeRefs, nodeIds: turn?.nodeIds ?? e.nodeIds, signals: signals.filter(s => s.eventId === e.eventId) };
    }).filter(e => e.reactionRefs.every(this.resolveSource));
  }
  captureConfirmation(receiptId) {
    const receipt = this.repo.get('tree_receipts', receiptId), event = receipt && this.repo.get('tree_change_events', receipt.eventIds[0]);
    if (!event || event.actor.kind !== 'user' || event.commandType !== 'confirmItem') fail('UI_CONFIRMATION', 'Only an actual trusted user confirmation receipt is strong confirmation evidence');
    const eventId = digest(['user-operation', receiptId]), id = digest(['episode', eventId]), existing = this.repo.get('tree_episodes', id); if (existing) return existing;
    if (event.ordinal !== this.repo.meta().lastEventOrdinal) fail('UI_CONFIRMATION_ORDER', 'Capture UI evidence in the same outer transaction as confirmation');
    const item = this.repo.get('tree_items', receipt.result.itemId);
    if (!item || item.kind !== 'understanding' || item.activeVersion !== receipt.result.version) fail('UI_CONFIRMATION', 'Confirmation must identify the exact current understanding version');
    const version = this.repo.get('tree_item_versions', digest(['item_version', item.id, item.activeVersion]));
    const previous = this.repo.get('tree_item_versions', digest(['item_version', item.id, version.supersedes]));
    if (previous?.sourceKind !== 'assistant_inferred') return null;
    const ref = { sessionId: 'arcfold-ui:' + this.repo.rootId(), seq: event.ordinal, sha256: digest(event) }, resolver = evidenceResolver(this.repo, this.resolveSource);
    const service = new SignalService({ repository: this.repo, resolveSource: resolver, context: () => ({ actor: event.actor }) });
    return this.repo.transaction(() => {
      const signal = service.record({ requestId: digest([id, 'signal']), expected: {}, input: { eventId, subjectRefs: [item.id], dimension: 'collaboration', subitem: 'inference_accepted', category: 'inference_accepted', polarity: 'strong', evidenceKind: 'ui', sourceRefs: [ref], nodeIds: [item.nodeId], confidence: 1 } }).result;
      this.repo.command('captureUserConfirmation', { requestId: id, expected: {}, input: { receiptId, sourceRefs: [ref] } }, program, () => {
        this.repo.save('tree_episodes', { id, eventId, signalIds: [signal.signalId], beforeRefs: [], reactionRefs: [ref], resolutionRefs: [], nodeIds: [item.nodeId], state: 'observed', start: event.createdAt, ordinal: event.ordinal, confirmationRef: receiptId }); return { episodeId: id };
      }); return this.repo.get('tree_episodes', id);
    });
  }
  // Controls come from a trusted explicit observation of a proposal and its
  // response. No-response is unknown; only actual rejecting evidence is rejected.
  control({ proposalRef, responseRefs, nodeIds, category, outcome, requestId }) {
    oneOf(outcome, ['ignored', 'unknown', 'rejected'], 'control outcome');
    oneOf(category, ['approved', 'adopted_proposal', 'confirmed_inference'], 'control category');
    const proposal = this.resolveSource(proposalRef);
    if (proposal?.role !== 'assistant' || proposal.origin !== 'model') fail('PROPOSAL_SOURCE', 'A control must identify the actual assistant proposal');
    sourceRefs([proposalRef], this.resolveSource); sourceRefs(responseRefs, this.resolveSource, { required: outcome !== 'unknown', user: outcome !== 'unknown' });
    for (const id of nodeIds) if (!this.repo.get('tree_nodes', id)) fail('NODE_NOT_FOUND', 'Unknown control node');
    const id = digest(['proposal-control', proposalRef, category]);
    return this.repo.command('recordProposalControl', { requestId, expected: {}, input: { proposalRef, responseRefs, nodeIds, category, outcome } }, program, () => {
      const old = this.repo.get('tree_episodes', id);
      this.repo.save('tree_episodes', { ...old, id, eventId: id, signalIds: [], beforeRefs: [proposalRef], reactionRefs: responseRefs, resolutionRefs: [], nodeIds,
        state: 'control', category, outcome, start: old?.start ?? this.repo.now(), ordinal: old?.ordinal ?? this.repo.meta().lastEventOrdinal + 1, history: [...(old?.history ?? []), { outcome, responseRefs }] }, old?.revision ?? null);
      return { episodeId: id };
    }).result;
  }
  material(episode) {
    return { ...episode, sources: unique([...episode.beforeRefs, ...episode.reactionRefs, ...episode.resolutionRefs]).map(ref => {
      const s = this.resolveSource(ref); if (!s) fail('SOURCE_CHANGED', 'Episode evidence was withdrawn'); return { ...s, ref, id: s.id ?? digest(ref) };
    }) };
  }
  hookCandidates() {
    const runs = this.repo.list('tree_hook_runs'), groups = new Map();
    for (const run of runs.filter(r => r.result.status === 'needs_action')) {
      const id = digest([run.logicalTurnId, run.methodId, run.version]);
      if (!groups.has(id)) groups.set(id, { id, logicalTurnId: run.logicalTurnId, methodId: run.methodId, version: run.version, hookRunIds: [], recovered: true });
      const group = groups.get(id); group.hookRunIds.push(run.id);
      group.recovered &&= runs.some(r => r.logicalTurnId === run.logicalTurnId && r.hookId === run.hookId && r.version === run.version && r.eventOrdinal > run.eventOrdinal && r.result.status === 'pass');
    }
    // These are execution observations, never additional human negative signals.
    return [...groups.values()].map(group => ({ ...group, kind: 'hook_omission_candidate', separateHumanSignal: false }));
  }
}
