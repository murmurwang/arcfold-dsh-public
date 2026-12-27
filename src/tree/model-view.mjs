import { canonicalJson, recordedItemReads } from './contracts.mjs';
import { CHECKPOINT_LEARNING } from './checkpoint-prompt.mjs';
import { REFLECTION_PROTOCOL } from './reflection-prompt.mjs';
import { INDUCTION_PROTOCOL } from './induction-prompt.mjs';

// The frozen job input is also the envelope that validates model output. It
// carries refs, hashes and bookkeeping that only the program reads. The model
// gets this view of it; validation keeps using the complete frozen input.
const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const SOURCE = ['id', 'role', 'origin', 'text', 'at', 'toolCallId', 'isError'];
// A native source projection: an id, a role and a durable log reference.
const isSource = value => object(value) && typeof value.id === 'string' && typeof value.role === 'string' && typeof value.text === 'string' &&
  object(value.ref) && typeof value.ref.sessionId === 'string' && typeof value.ref.sha256 === 'string';

/** A source keeps its id and wording; text is its complete flattened content. */
export function sourceView(source) {
  return { ...pick(source, SOURCE), ...(object(source.elided) ? { elided: { chars: source.elided.chars } } : {}) };
}
function stripSegmentSupplements(segment) {
  if (typeof segment?.text !== 'string' || segment.key !== 'node:' + segment.nodeId || !segment.text.includes('"supplements":')) return segment;
  const background = JSON.parse(segment.text);
  delete background.supplements;
  return { ...segment, text: canonicalJson(background) };
}
const segmentView = segment => typeof segment.text === 'string' ? pick(segment, ['key', 'nodeId', 'text']) : walk(segment);
const listed = (value, view) => Array.isArray(value) ? value.map(row => object(row) ? view(row) : walk(row)) : walk(value);
const fields = {
  context: value => listed(value, segmentView),
  constraints: value => listed(value, segmentView),
  exposures: value => listed(value, row => {
    const reads = recordedItemReads(row);
    return { ...pick(row, ['id', 'nodeIds', 'itemVersions', 'visibleItemVersions', 'role']),
      ...(reads.length ? { itemReadVersions: reads } : {}) };
  }),
  changeReceipts: value => listed(value, row => pick(row, ['commandType', 'entityIds', 'beforeVersions', 'afterVersions'])),
  signals: value => listed(value, row => walk(Object.fromEntries(Object.entries(row).filter(([key]) => !['eventId', 'createdAt', 'updatedAt'].includes(key))))),
};
function walk(value, modelProjection = true) {
  if (Array.isArray(value)) return value.map(row => walk(row, modelProjection));
  if (!object(value)) return value;
  if (isSource(value)) return modelProjection ? sourceView(value) : value;
  const entries = Object.entries(value).filter(([key]) => key !== 'supplements');
  return Object.fromEntries(entries.map(([key, child]) => {
    let filtered = child;
    if (key === 'knownItems' && Array.isArray(child)) filtered = child.filter(item => item?.kind !== 'supplement');
    if ((key === 'context' || key === 'constraints') && Array.isArray(child)) filtered = child.map(stripSegmentSupplements);
    return [key, modelProjection && Object.hasOwn(fields, key) ? fields[key](filtered) : walk(filtered, modelProjection)];
  }));
}

// Keep the complete extraction list. Matching still has its own ordered
// membership, and a retry without the extraction list must stand alone.
function episodeView(payload) {
  const { duties, items, existing } = payload;
  if (!duties?.includes('extract') || !duties.includes('match') ||
      !items?.length || !existing?.length) return payload;
  const originals = new Map();
  for (const row of existing) {
    originals.set(row.id, originals.has(row.id) ? null : canonicalJson(row));
  }
  return { ...payload, items: items.map(row => {
    const original = originals.get(row.id);
    if (!original || !row.id || !Number.isInteger(row.version) || original !== canonicalJson(row)) return row;
    const ref = { id:row.id, version:row.version, fullText:'全文和未解问题见 existing 中同编号同版本的认识，已展开' };
    return Buffer.byteLength(canonicalJson(ref)) < Buffer.byteLength(original) ? ref : row;
  }) };
}

/** Deterministic model-facing view of a frozen auxiliary job input. */
export function modelView(input) {
  if (input.role === 'learning' && input.outputProtocol === 'episode-v1') return { ...episodeView(input.payload), role:input.role, jobId:input.jobId, outputProtocol:input.outputProtocol };
  if (input.role === 'answer_review') return { ...pick(input, ['role', 'jobId']), ...input.review };
  if (input.role === 'learning' && input.outputProtocol === CHECKPOINT_LEARNING) {
    return walk({ ...pick(input, ['role', 'jobId', 'outputProtocol', 'catalog', 'summary', 'episode', 'signalTypes', 'earlierSignalSources']),
      ...(input.learningExamples ? { learningExamples: input.learningExamples.map(row => pick(row, ['userId', 'assistant'])) } : {}),
      turns: input.turns.map(turn => pick(turn, ['turnId', 'sources', 'visibleItemIds'])),
      trigger: { reason: input.trigger.reason }, scope: pick(input.scope, ['nodeId', 'path']) });
  }
  if (input.role === 'consolidation' && input.outputProtocol === INDUCTION_PROTOCOL) {
    const understandings = input.understandings.map(item =>
      pick(item, ['id', 'nodeId', 'version', 'content', 'source', 'subsumed', 'truncated', 'userProtected', 'model', 'suspended']));
    const methods = input.methods.map(item => ({
      ...pick(item, ['id', 'nodeId', 'version', 'excerpt', 'userProtected']),
      servesItemId: item.implementation.servesItemId,
      hasHooks: item.implementation.hooks.length > 0,
      hasScripts: item.implementation.scripts.length > 0,
    }));
    return { ...pick(input, ['role', 'jobId', 'outputProtocol', 'nodes', 'modeling']),
      trigger: { reason: input.trigger.reason }, understandings, methods,
      ...(input.scopeCheck ? { scopeCheck: input.scopeCheck } : {}) };
  }
  if (input.role === 'verification' && input.outputProtocol === REFLECTION_PROTOCOL) {
    const candidates = new Map(input.catalog.map(item => [item.id, item.version]));
    const ids = versions => [...new Set(versions.filter(row => candidates.get(row.itemId) === row.version).map(row => row.itemId))];
    const turns = input.turns.map(turn => ({ turnId: turn.turnId, sources: turn.sources, pathNodeIds: turn.pathNodeIds,
      visibleItemIds: ids(turn.visibleItemVersions), fullItemIds: ids(turn.fullItemVersions),
      truncatedItemIds: ids(turn.truncatedItemVersions), readItemIds: ids(turn.readItemVersions) }));
    return walk({ ...pick(input, ['role', 'jobId', 'outputProtocol', 'signals', 'nodes', 'catalog', 'existing']), turns });
  }
  return walk(input);
}

// A native job message may predate the projection above. The saved source
// remains authoritative for recovery, while the request uses the reduced view.
export function projectJobMessage(message) {
  const block = message.content[0];
  if (message.content.length !== 1 || block.type !== 'text' || !block.text.includes('supplement')) return message;
  const text = canonicalJson(walk(JSON.parse(block.text), false));
  return text === block.text ? message : { ...message, content: [{ ...block, text }] };
}
