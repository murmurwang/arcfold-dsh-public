import { LANGUAGE_LABEL_IDS, MEASUREMENT_LABELS, MEASUREMENT_SIGNAL_FORMAT } from './measurement-signals.mjs';
import { canonicalJson, digest, fail, recordedItemReads } from './contracts.mjs';
import { ItemService } from './items.mjs';
import { compactLearningSource } from './experience.mjs';
import { freezeSignalSubject, mainExposureInvocation } from './signals.mjs';
import { modelView } from './model-view.mjs';
import { validateOutput } from './prompts.mjs';
import { learningCorrectionIntent } from './jobs.mjs';
import { buildLearningExample } from './learning-example.mjs';
import { CHECKPOINT_LEARNING, checkpointExampleInstructions, checkpointLearningPrompt } from './checkpoint-prompt.mjs';

export const LEARNING_CHECKPOINT_TURNS = 20;
const finished = new Set(['committed', 'failed', 'invalid_output', 'stale', 'cancelled']);
const itemKinds = ['fact', 'understanding', 'method'];
const actor = { kind: 'program', id: 'tree-checkpoint-learning' };
const versionKey = (id, version) => digest(['item_version', id, version]);
const unique = values => [...new Map(values.map(value => [canonicalJson(value), value])).values()];
const order = (a, b) => a.startedAt.localeCompare(b.startedAt) || a.sessionId.localeCompare(b.sessionId) || a.nativeTurn - b.nativeTurn || a.id.localeCompare(b.id);
const retryableOutput = job => job.checkpointOutputRetry === true && job.resultHash &&
  (job.status === 'stale' || job.status === 'invalid_output' && ['OUTPUT_JSON', 'OUTPUT_LIMIT', 'INVALID_OUTPUT'].includes(job.error?.code));
const retryKey = id => digest(['retry-learning-checkpoint', id]);

export function linkedMethodInput({ short, long, extra, expectedEffect }, servesItemId, sourceRefs) {
  return { kind: ['steps', 'tool'].includes(extra.kind) ? 'technique' : 'collaboration',
    short: short ? { basis: '', ...short } : null, long, servesItemId, extra, sourceRefs,
    hooks: [], scriptRequests: [], ...(expectedEffect ? { expectedEffect } : {}) };
}

export class CheckpointLearningService {
  constructor({ repository, experience, contextBuilder, jobs, modelConfig, signals, learningExamplesAndAnswerReview = false }) {
    Object.assign(this, { repo: repository, experience, builder: contextBuilder, jobs, config: modelConfig, signals, learningExamplesAndAnswerReview });
    this.resolveSource = contextBuilder.resolveSource;
  }

  pendingTurns(nodeId) {
    const node = this.builder.node(nodeId);
    const turns = this.experience.turns(nodeId, { includeInterrupted: false })
      .filter(turn => node.learnedCorrections?.[turn.id] !== turn.assignmentRevision);
    if (node.learnedThroughTurnId) {
      const through = this.repo.get('tree_turns', node.learnedThroughTurnId);
      if (!through) fail('LEARNING_WATERMARK', 'The recorded learning boundary could not be verified');
      return turns.filter(turn => order(turn, through) > 0);
    }
    // Older jobs prove only a consecutive prefix with the same assignments.
    const prior = new Set(this.repo.list('tree_jobs', job => job.role === 'learning' && job.status === 'committed' &&
      !job.invalidated && job.nodeIds[0] === nodeId && job.input.currentTurn)
      .map(job => canonicalJson([job.input.currentTurn.id, job.input.currentTurn.assignmentRevision])));
    const first = turns.findIndex(turn => !prior.has(canonicalJson([turn.id, turn.assignmentRevision])));
    return first < 0 ? [] : turns.slice(first);
  }

  planCorrections(onError) {
    this.planOutputRetries(onError);
    for (const intent of this.repo.list('tree_jobs', job => job.status === 'queued' && learningCorrectionIntent(job))) {
      const turn = this.repo.get('tree_turns', intent.input.turnId), [nodeId] = intent.nodeIds;
      if (turn?.assignmentRevision !== intent.input.assignmentRevision || !turn.nodeIds.includes(nodeId) ||
          ['failed', 'interrupted'].includes(turn.status)) {
        this.repo.command('discardLearningCorrection', { requestId: digest(['discard-learning-correction', intent.id]), expected: {}, input: { intentId: intent.id } }, actor, () => {
          this.repo.save('tree_jobs', { ...intent, status: 'stale', error: 'assignment_corrected' }, intent.revision);
          return { intentId: intent.id };
        });
      } else if (turn.status === 'settled') {
        try { this.enqueue(nodeId, 'assignment_correction', [turn], intent.id); }
        catch (error) { onError(error, { nodeId, intentId: intent.id }); }
      }
    }
  }

  planOutputRetries(onError) {
    for (const job of this.repo.list('tree_jobs', retryableOutput)) {
      if (this.repo.get('tree_jobs', digest(['model_job', 'learning', retryKey(job.id)]))) continue;
      const [nodeId] = job.nodeIds, node = this.repo.get('tree_nodes', nodeId), { base, correction } = job.input.checkpoint;
      if (!node || node.deleted || (node.learnedThroughTurnId ?? null) !== base) continue;
      try {
        const last = this.repo.get('tree_turns', job.input.turns.at(-1).turnId);
        if (!last) continue;
        const intent = correction && this.repo.get('tree_jobs', correction);
        if (correction && (intent?.status !== 'queued' || last.status !== 'settled' ||
            last.assignmentRevision !== intent.input.assignmentRevision || !last.nodeIds.includes(nodeId))) continue;
        const pending = correction ? [last] : this.pendingTurns(nodeId).filter(turn => order(turn, last) <= 0);
        this.enqueue(nodeId, job.trigger.reason, pending, correction, job);
      } catch (error) { onError(error, { nodeId, jobId: job.id }); }
    }
  }

  catalog(nodeIds) {
    return this.repo.listByNodeIds('tree_items', nodeIds, item =>
      itemKinds.includes(item.kind) && ['active', 'subsumed'].includes(item.lifecycle) && !item.stale)
      .flatMap(item => {
        const version = this.repo.get('tree_item_versions', versionKey(item.id, item.activeVersion));
        if (!version || version.sourceRefs.some(ref => !this.resolveSource(ref))) return [];
        const method = item.kind === 'method' ? this.repo.get('tree_methods', digest(['method', item.id, item.activeVersion])) : null;
        if (item.kind === 'method' && !method) return [];
        const body = method ? [method.long?.name, method.long?.description, method.short?.action].filter(Boolean).join('；') : version.content;
        return [{ id: item.id, kind: item.kind, nodeId: item.nodeId, version: version.version, userProtected: item.userProtected,
          subsumed: item.lifecycle === 'subsumed', excerpt: [...body.replace(/\s+/gu, ' ')].slice(0, 80).join('') }];
      });
  }

  exposureItems(turn) {
    return unique(this.repo.list('tree_exposures', exposure => !exposure.revoked && exposure.modelSessionId === turn.sessionId)
      .filter(exposure => mainExposureInvocation(this.repo, exposure)?.nativeTurn === turn.nativeTurn)
      .flatMap(exposure => [...(exposure.visibleItemVersions ?? exposure.itemVersions), ...recordedItemReads(exposure)])
      .map(ref => ref.itemId));
  }

  requestCompaction(nodeId) {
    const turn = this.pendingTurns(nodeId).at(-1);
    if (!turn) return null;
    const node = this.builder.node(nodeId);
    if (node.pendingLearningThroughTurnId !== turn.id || node.pendingLearningReason !== 'compaction') {
      this.repo.command('requestLearningCheckpoint', { requestId: digest(['compaction-learning', nodeId, turn.id, node.revision]),
        expected: { ['tree_nodes:' + nodeId]: node.revision }, input: { nodeId, turnId: turn.id } }, actor, () => {
        this.repo.save('tree_nodes', { ...node, pendingLearningThroughTurnId: turn.id, pendingLearningReason: 'compaction' }, node.revision);
        return { nodeId, turnId: turn.id };
      });
    }
    return this.enqueue(nodeId, 'compaction');
  }

  enqueue(nodeId, reason, pending = this.pendingTurns(nodeId), correction = null, retry = null) {
    if (!pending.length || this.repo.list('tree_jobs', job => job.role === 'learning' && job.nodeIds[0] === nodeId && !finished.has(job.status)).length) return null;
    const node = this.builder.node(nodeId), path = this.repo.ancestors(nodeId).map(({ id, name }) => ({ id, name }));
    const ids = path.map(goal => goal.id), catalog = this.catalog(ids), previous = this.builder.summary(node);
    const summary = previous ? { oneLine: previous.oneLine, status: previous.body.status, next: previous.body.next, pending: previous.body.pending ?? [] } : null;
    const episode = ['node_leave', 'leave_timeout', 'node_complete'].includes(reason)
      ? { previous: summary, priorTurns: previous?.throughTurnIds.length ?? 0, totalTurns: this.experience.turns(nodeId, { includeInterrupted: false }).length }
      : null;
    const through = pending.at(-1);
    const config = this.config('learning', { turnId: through.id, nodeIds: [nodeId] });
    const input = { role: 'learning', outputProtocol: CHECKPOINT_LEARNING,
      scope: { nodeId, path, nodeIds: [nodeId], ancestorPaths: [ids], treeRevision: this.repo.meta().treeRevision },
      turns: [], sources: [], catalog,
      ...(this.learningExamplesAndAnswerReview ? { learningExamples: [] } : {}), knownItems: catalog.map(({ id, kind, nodeId, version }) => ({ id, kind, nodeId, version })),
      allowedIds: { nodeIds: ids, subjectIds: catalog.map(item => item.id), fileIds: [] }, changeReceipts: [],
      summary, episode, signalFormat: MEASUREMENT_SIGNAL_FORMAT,
      signalTypes: LANGUAGE_LABEL_IDS.map(type => ({ type, ...MEASUREMENT_LABELS[type] })), earlierSignalSources: [],
      checkpoint: { base: node.learnedThroughTurnId ?? null, summaryId: node.currentSummaryId ?? null,
        through: retry?.input.checkpoint.through ?? through.id, ...(correction ? { correction } : {}) } };
    const trigger = { kind: 'learning_checkpoint', producerRole: 'program', reason, modelSourceTurnId: through.id,
      ...(retry ? { retriesCheckpoint: retry.id } : {}) };
    // UTF-8 bytes are an upper bound on text tokens for the configured
    // byte-pair encoders. Count the complete projected job plus its reply.
    const window = config.contextWindow ?? 128000, response = config.maxTokens ?? 8192;
    const budget = window - response - Buffer.byteLength(checkpointLearningPrompt + (input.learningExamples ? checkpointExampleInstructions : '')) - 1024;
    const revisions = Object.fromEntries(catalog.map(({ id }) => ['tree_items:' + id, this.repo.get('tree_items', id).revision]));
    if (correction) revisions['tree_jobs:' + correction] = this.repo.get('tree_jobs', correction).revision;
    for (const turn of pending) {
      const material = this.experience.material(turn);
      if (material.revokedRefs.length) fail('SOURCE_CHANGED', 'Checkpoint contains a withdrawn original');
      const sources = material.sources.filter(source =>
        source.role === 'user' && source.origin === 'user' || source.role === 'assistant' && source.origin === 'model').map(compactLearningSource);
      input.turns.push({ turnId: turn.id, assignmentRevision: turn.assignmentRevision, sources, visibleItemIds: this.exposureItems(turn) });
      const bytes = Buffer.byteLength(canonicalJson(modelView({ ...input, jobId: '0'.repeat(64), trigger })));
      if (bytes > budget) { input.turns.pop(); break; }
      input.sources.push(...sources);
      revisions['tree_turns:' + turn.id] = turn.revision;
    }
    if (!input.turns.length) fail('CHECKPOINT_CAPACITY', 'A single frozen turn and its catalog exceed the model context');
    input.sources = unique(input.sources);
    // Recent prior originals let a signal keep its identity across checkpoints.
    // Fit only complete excerpts and leave the normal learning window intact.
    const earlierTurns = this.experience.turns(nodeId, { includeInterrupted: false })
      .filter(turn => order(turn, pending[0]) < 0 && turn.nodeIds.every(goal => ids.includes(goal))).slice(-20).reverse();
    for (const turn of earlierTurns) for (const source of this.experience.material(turn).sources) {
      if (source.role !== 'user' || source.origin !== 'user') continue;
      input.earlierSignalSources.push(compactLearningSource(source));
      if (Buffer.byteLength(canonicalJson(modelView({ ...input, jobId: '0'.repeat(64), trigger }))) > budget) {
        input.earlierSignalSources.pop();
        continue;
      }
      revisions['tree_turns:' + turn.id] = turn.revision;
    }
    if (input.learningExamples) {
      for (const group of input.turns) {
        const turn = this.repo.get('tree_turns', group.turnId);
        for (const user of group.sources.filter(source => source.origin === 'user' && source.role === 'user')) {
          const previous = this.experience.sources.precedingAnswer(turn.sessionId, turn.nativeTurn, user);
          if (!previous) continue;
          const priorTurn = previous.priorTurn === null ? null : this.repo.list('tree_turns', row =>
            row.sessionId === turn.sessionId && row.nativeTurn === previous.priorTurn)[0];
          const assistant = priorTurn?.status === 'settled' && priorTurn.nodeIds.every(id => ids.includes(id)) &&
            previous.assistant?.content.every(block => block.type === 'text') &&
            this.resolveSource(previous.assistant.ref) ? previous.assistant : null;
          const candidate = { userId: user.id, userRef: user.ref, at: user.at, firstTurn: previous.firstTurn,
            assistantRef: assistant?.ref ?? null, ...(assistant && [...assistant.text].length > 1500 ? { assistant: assistant.text } : {}) };
          input.learningExamples.push(candidate);
          const size = () => Buffer.byteLength(canonicalJson(modelView({ ...input, jobId: '0'.repeat(64), trigger })));
          if (candidate.assistant && size() > budget) delete candidate.assistant;
          if (size() > budget) input.learningExamples.pop();
          if (assistant) revisions['tree_turns:' + priorTurn.id] = priorTurn.revision;
        }
      }
      input.learningExamples.sort((a, b) => a.at.localeCompare(b.at) || a.userRef.seq - b.userRef.seq || a.userId.localeCompare(b.userId));
    }
    const last = input.turns.at(-1).turnId;
    const key = retry ? retryKey(retry.id) : correction ? digest(['checkpoint-learning-correction', correction]) : digest(['checkpoint-learning', nodeId, last]);
    return this.jobs.enqueue({ role: 'learning', key, nodeIds: [nodeId], input, revisionSet: revisions, config,
      trigger: { ...trigger, turnId: last } });
  }

  applyResult(raw, { job, requestId }) {
    this.jobs.assertCurrent(job);
    const output = validateOutput('learning', raw, job.input), [nodeId] = job.nodeIds;
    const { checkpoint, turns, scope } = job.input, last = turns.at(-1).turnId;
    const current = this.builder.node(nodeId);
    const itemSource = { kind: 'model', role: 'learning', id: job.id };
    const service = new ItemService({ repository: this.repo, resolveSource: this.resolveSource,
      context: () => ({ actor: itemSource, nodeIds: scope.ancestorPaths[0] }) });
    const refs = ids => unique(ids.map(id => job.input.sources.find(source => source.id === id).ref));
    const expected = ids => Object.fromEntries(ids.map(id => ['tree_items:' + id, this.repo.get('tree_items', id).revision]));
    return this.repo.command('applyLearningCheckpoint', { requestId, expected: job.inputRevisionSet,
      input: { nodeId, jobId: job.id, throughTurnId: last, sourceRefs: job.input.sources.map(source => source.ref) } }, actor, () => {
      const rejected = [...(job.rejectedItems ?? [])];
      const reject = (item, code, message) => rejected.push({ item, code, message });
      for (const row of [...output.existing, ...output.changes]) {
        const id = row.itemId ?? row.targetId, snapshot = job.input.catalog.find(item => item.id === id), item = this.repo.get('tree_items', id);
        if (!item || item.activeVersion !== snapshot.version || item.nodeId !== snapshot.nodeId || item.stale ||
            item.userProtected !== snapshot.userProtected || item.lifecycle !== (snapshot.subsumed ? 'subsumed' : 'active'))
          fail('JOB_STALE', 'A referenced learning item changed after the checkpoint was frozen');
      }
      const categories = job.input.signalFormat === MEASUREMENT_SIGNAL_FORMAT
        ? this.signals.recordCategories(output.signals.map(({ type, ...row }) => ({ category: type, ...row })), {
          job, requestId, onRejected: (index, error) => reject(`signals[${index}]`, error.code, error.message),
        })
        : [];
      if (job.input.signalFormat !== MEASUREMENT_SIGNAL_FORMAT && output.signals.length)
        reject('signals', 'HISTORICAL_SIGNAL_FORMAT', 'Frozen historical signals are retained with the job and are not written as new measurements');
      const exampleFor = (sourceIds, choice) => job.input.learningExamples ?
        { learningExample: buildLearningExample(job.input.learningExamples, sourceIds, choice, this.resolveSource) } : {};
      const save = (partition, proposal, index, goal, sourceIds, choice) => {
        const result = service.commitProposal({ requestId: digest([requestId, partition, index]), expected: {},
          input: { nodeId: goal, [partition]: [{ ...proposal, ...exampleFor(sourceIds, choice) }] } }).result[partition];
        if (result.status !== 'applied') { reject(`${partition}[${index}]`, result.code, result.reason); return null; }
        const [id] = result.itemIds, item = this.repo.get('tree_items', id);
        const sourceTurnId = turns.find(turn => turn.sources.some(source => sourceIds.includes(source.id)))?.turnId ?? last;
        this.repo.save('tree_items', { ...item, producerRole: 'learning', producerJobId: job.id, sourceTurnId }, item.revision);
        return id;
      };
      for (const [index, entry] of output.existing.entries()) if (entry.restore) {
        const { itemId } = entry, item = this.repo.get('tree_items', itemId);
        service.restore({ requestId: digest([requestId, 'restore', index]), expected: expected([itemId]),
          input: { itemId, version: item.activeVersion, sourceRefs: refs(entry.sourceIds) } });
      }
      const facts = output.facts.map(({ nodeId, sourceIds, example, ...proposal }, i) => save('facts', { ...proposal, sourceRefs: refs(sourceIds) }, i, nodeId, sourceIds, example));
      const understandings = output.understandings.map(({ nodeId, sourceIds, example, ...proposal }, i) =>
        save('understandings', { ...proposal, sourceRefs: refs(sourceIds) }, i, nodeId, sourceIds, example));
      const methods = output.methods.map(({ serves, nodeId, sourceIds, example, ...proposal }, i) => {
        const alias = /^([uf])(0|[1-9]\d*)$/.exec(serves), target = alias ? (alias[1] === 'u' ? understandings : facts)[Number(alias[2])] : serves;
        if (alias && !target) {
          reject(`methods[${i}]`, 'METHOD_TARGET_INVALID', 'The checkpoint fact or understanding this method serves was rejected');
          return null;
        }
        const item = this.repo.get('tree_items', target), snapshot = job.input.catalog.find(row => row.id === target);
        if (!item || item.lifecycle !== 'active' || item.stale || !scope.ancestorPaths[0].includes(item.nodeId) ||
            snapshot && item.activeVersion !== snapshot.version) fail('JOB_STALE', 'The fact or understanding this method serves has changed');
        const effect = proposal.expectedEffect;
        if (effect?.subject) proposal.expectedEffect = { ...effect, subject: freezeSignalSubject(effect.subject, job.input) };
        return save('methods', linkedMethodInput(proposal, target, refs(sourceIds)), i, nodeId, sourceIds, example);
      });
      for (const [index, change] of output.changes.entries()) {
        if (!change.content.trim()) { reject(`changes[${index}]`, 'INVALID_FIELD', 'Invalid updated content'); continue; }
        service.markLearningChange({ requestId: digest([requestId, 'change', index]), expected: expected([change.targetId]),
          input: { itemId: change.targetId, version: change.targetVersion, mark: change.mark, content: change.content, sourceRefs: refs(change.sourceIds), ...exampleFor(change.sourceIds, change.example) } });
      }
      const result = { facts: { itemIds: facts.filter(Boolean) }, understandings: { itemIds: understandings.filter(Boolean) },
        methods: { itemIds: methods.filter(Boolean) }, categories,
        existing: output.existing.map(({ sourceIds, ...row }) => ({ ...row, sourceRefs: refs(sourceIds) })),
        ...(rejected.length ? { rejected } : {}) };
      if (checkpoint.correction) {
        const intent = this.repo.get('tree_jobs', checkpoint.correction);
        this.repo.save('tree_jobs', { ...intent, status: 'committed', ownedJobId: job.id }, intent.revision);
        this.repo.save('tree_nodes', { ...current, learnedCorrections: { ...current.learnedCorrections, [last]: turns[0].assignmentRevision } }, current.revision);
        return { ...result, correctedTurnId: last };
      }
      const replaceSummary = !rejected.some(row => row.item === 'summary');
      const summaryId = replaceSummary ? this.saveSummary(current, job, output.summary) : current.currentSummaryId ?? null;
      const finalTurn = this.repo.get('tree_turns', last);
      const remainder = [
        { turn: this.repo.get('tree_turns', checkpoint.through), reason: job.trigger.reason },
        ...(current.pendingLearningThroughTurnId ? [{ turn: this.repo.get('tree_turns', current.pendingLearningThroughTurnId), reason: current.pendingLearningReason }] : []),
      ].filter(row => row.turn && order(row.turn, finalTurn) > 0).sort((a, b) => order(b.turn, a.turn))[0];
      const summary = replaceSummary ? { currentSummaryId: summaryId, summaryNameStale: false } : {};
      this.repo.save('tree_nodes', { ...current, ...summary, learnedThroughTurnId: last,
        pendingLearningThroughTurnId: remainder?.turn.id ?? null,
        pendingLearningReason: remainder?.reason ?? null }, current.revision);
      return { ...result, summaryId, learnedThroughTurnId: last };
    }).result;
  }

  saveSummary(node, job, { oneLine, ...body }) {
    const old = node.currentSummaryId && this.repo.get('tree_summaries', node.currentSummaryId), previous = this.builder.summary(node);
    const version = (old?.version ?? 0) + 1, id = digest(['summary', node.id, version]);
    const ids = job.input.turns.map(turn => turn.turnId), throughTurnIds = [...new Set([...(previous?.throughTurnIds ?? []), ...ids])];
    const assignmentVersions = Object.fromEntries(throughTurnIds.map(turnId => [turnId, this.repo.get('tree_turns', turnId).assignmentRevision]));
    this.repo.save('tree_summaries', { id, nodeId: node.id, version, oneLine, body: { ...body, outputs: previous?.body?.outputs ?? [] },
      throughTurnIds, assignmentVersions, sourceRefs: job.input.sources.map(source => source.ref), previousVersion: old?.version ?? null,
      sourceWatermark: digest(assignmentVersions), reason: job.trigger.reason, jobId: job.id });
    return id;
  }
}
