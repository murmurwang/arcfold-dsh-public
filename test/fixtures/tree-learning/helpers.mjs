import { randomUUID } from 'node:crypto';
import { setup } from '../tree-context/helpers.mjs';
import { EpisodeSignals } from '../../../src/tree/signals.mjs';
import { ClusterService } from '../../../src/tree/clusters.mjs';
import { CheckpointLearningService } from '../../../src/tree/checkpoint-learning.mjs';
import { digest } from '../../../src/tree/contracts.mjs';

export const emptyLearning = () => ({ understandings: [], revisions: [], methods: [], supplements: [], categories: [] });
export const checkpointResult = (overrides = {}) => ({
  signals: [], facts: [], understandings: [], methods: [], existing: [], changes: [],
  summary: { oneLine: '合成概况', status: '', next: '', pending: [] }, ...overrides,
});
export const emptyVerification = () => ({ operations: [], missed: [], verifications: [], formatFixes: [], clusters: [], proposals: { understandings: [], methods: [] }, probes: [] });
export function mainItemRows(f, nodeId) {
  const layer = f.builder.build([nodeId], 'main').segments.find(segment => segment.nodeId === nodeId);
  return layer.layerRows.filter(row => row.itemVersion !== undefined);
}
export function learningFixture(t, options = {}) {
  const f = setup(t), signals = new EpisodeSignals({ repository: f.repo, resolveSource: f.resolveSource, experience: f.experience });
  const clusters = new ClusterService({ repository: f.repo, signals });
  const checkpoints = new CheckpointLearningService({ repository: f.repo, experience: f.experience, contextBuilder: f.builder, jobs: f.jobs, modelConfig: f.config, signals, ...options });
  // These observers still test historical categories and their old evidence.
  // Seed those records separately from the current checkpoint result.
  const learning = { enqueue(turnId, nodeId) {
    const old = f.repo.list('tree_jobs', job => job.role === 'learning' && job.nodeIds[0] === nodeId && job.trigger.turnId === turnId)[0];
    const pending = checkpoints.pendingTurns(nodeId), at = pending.findIndex(turn => turn.id === turnId);
    const job = old ?? checkpoints.enqueue(nodeId, 'node_leave', pending.slice(0, at + 1));
    const turn = f.repo.get('tree_turns', turnId), sources = job.input.turns.find(row => row.turnId === turnId).sources;
    return { ...job, input: { ...job.input, currentTurn: { id: turnId, assignmentRevision: turn.assignmentRevision, sourceIds: sources.map(source => source.id) } } };
  } };
  let sequence = 0;
  // Unlike the generic fixture's create(), this seeds only a goal, without
  // an artificial attribution that would leave a permanently open turn.
  function seedGoal(name, parentId = f.repo.rootId()) {
    const id = randomUUID();
    f.repo.transaction(() => f.repo.save('tree_nodes', { id, parentId, name, status: 'active', statusOrigin: 'user',
      sourceRefs: [f.ref], lastOwnTurnAt: null, lastSummaryWatermark: null }));
    return id;
  }
  async function turn(nodeId, text = '合成用户反馈', sessionId = 'native-main', extraNodes = []) {
    const input = f.begin(sessionId, ++sequence, text); f.owner.targetNodeId = nodeId;
    const result = await f.attributed(input), id = result.id;
    if (extraNodes.length) { f.asUser(); f.tree.correctAssignment(f.cmd({ turnId: id, nodeIds: [nodeId, ...extraNodes], sourceRefs: [] }, f.expected('tree_turns', id))); }
    f.finish(input); f.settle(id); return f.repo.get('tree_turns', id);
  }
  function complete(job, output) {
    const replacements = new Set(output.revisions?.map(revision => revision.replacedByIndex));
    const result = Object.hasOwn(output, 'summary') ? output : checkpointResult({
      understandings: (output.understandings ?? []).filter((_row, index) => !replacements.has(index))
        .map(({ content, source, sourceIds }) => ({ content, source, sourceIds, nodeId: job.nodeIds[0] })),
      changes: (output.revisions ?? []).map(({ targetId, targetVersion, mark, sourceRefs, sourceIds, replacedByIndex }) =>
        ({ targetId, targetVersion, mark, sourceIds, content: output.understandings[replacedByIndex].content })),
    });
    f.jobs.prepare(job.id); f.jobs.submit(job.id);
    f.jobs.receive(job.id, { message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(result) }] }, nativeLogRef: 'synthetic-learning#1', eventsHash: digest(result) });
    const validated = f.jobs.validate(job.id);
    return validated.status === 'validated' ? f.jobs.commit(job.id, (result, ctx) => {
      const receipt = checkpoints.applyResult(result, ctx);
      if (output.categories?.length) signals.recordLegacyCategories(output.categories, { job, requestId: digest([job.id, 'fixture-categories']) });
      return receipt;
    }) : validated;
  }
  async function feedback(nodeId, category, text = '合成反馈', extraNodes = []) {
    const experience = await turn(nodeId, text, 'native-main', extraNodes), job = learning.enqueue(experience.id, nodeId);
    const source = job.input.sources.find(s => s.role === 'user' && job.input.currentTurn.sourceIds.includes(s.id));
    const output = { ...emptyLearning(), categories: [{ category, note: '合成分类，非真实语义判分', sourceId: source.id, subjectIds: [] }] };
    return { turn: experience, job: complete(job, output), source, output };
  }
  return { ...f, signals, clusters, learning, seedGoal, turn, complete, feedback };
}
