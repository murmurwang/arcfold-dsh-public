import { MEASUREMENT_LABELS, MEASUREMENT_SIGNAL_FORMAT } from './measurement-signals.mjs';
import { createHash } from 'node:crypto';
import { DomainError, canonicalJson, jsonClone, sortedJson } from '../store.mjs';
export { canonicalJson, jsonClone, sortedJson };
export const SCHEMA = 'arcfold.goal-tree/v3';
export const SCHEMA_VERSION = 1;
export const CONTRACT = 'arcfold.tree.v3.1';
export const digest = value => createHash('sha256').update(canonicalJson(value)).digest('hex');
export const fail = (code, message, status = 409) => { throw new DomainError(code, message, status); };
export const count = text => [...text].length;
export function text(value, field, max = 2000, empty = false) {
  if (typeof value !== 'string' || value.includes('\0') || (!empty && !value.trim()) || count(value) > max) fail('INVALID_FIELD', `Invalid ${field}`, 400);
  return value;
}
export function array(value, field, max = 2000) {
  if (!Array.isArray(value) || value.length > max) fail('INVALID_FIELD', `Invalid ${field}`, 400); return value;
}
export function oneOf(value, choices, field) { if (!choices.includes(value)) fail('INVALID_FIELD', `Invalid ${field}`, 400); return value; }
export function integer(value, field, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail('INVALID_FIELD', `Invalid ${field}`, 400); return value;
}
export function shape(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || required.some(k => !Object.hasOwn(value, k)) ||
      Object.keys(value).some(k => !required.includes(k) && !optional.includes(k))) fail('INVALID_SHAPE', 'Missing or unknown fields', 400);
  return value;
}
export const STATUSES = ['active', 'paused', 'completed', 'abandoned'];
// The current model roles still write the original signal format.
export const LEGACY_CATEGORIES = ['not_understood', 'misread', 'restart', 'repeated', 'overdone', 'omitted', 'misreported', 'redo', 'proceeded', 'approved', 'adopted_proposal', 'confirmed_inference'];
export const ASSESSMENT_SIGNAL_FORMAT = 'assessment-v1';
export const PULL_BACK_ASSESSMENTS = Object.freeze({ tracking: '目标追踪', alignment: '目标对齐' });
export const CATEGORIES = Object.freeze(Object.fromEntries([
  ['misread', '指出理解错', '指令理解', 'negative'],
  ['restart', '要求回头重来', '指令理解', 'negative'],
  ['clarify_meaning', '补充解释同一句话', '指令理解', 'negative'],
  ['restate_goal', '重复交代在做哪件事', '目标追踪', 'negative'],
  ['pull_back', '把助手拉回正题', null, 'negative'],
  ['useless_step', '指出这一步对大事没用', '目标对齐', 'negative'],
  ['restate_progress', '重复交代做到了哪', '经历回忆', 'negative'],
  ['redo_done', '指出重做了做过的', '经历回忆', 'negative'],
  ['restate_decision', '重复交代已定的事', '决策沿用', 'negative'],
  ['outdated', '指出用了过时的', '决策沿用', 'negative'],
  ['restate_preference', '重复交代偏好', '偏好沿用', 'negative'],
  ['misapplied', '指出用错了地方', '范围控制', 'negative'],
  ['overdone', '指出多做了', '范围控制', 'negative'],
  ['inference_rejected', '推断被推翻', '意图推断', 'negative'],
  ['guessed', '没问就猜着做', '意图澄清', 'negative'],
  ['asked_known', '问了已经说过的', '意图澄清', 'negative'],
  ['remind_method', '提醒用上已有的做法', '做法遵循', 'negative'],
  ['reteach', '把教过的再教一遍', '做法遵循', 'negative'],
  ['general_fix', '没教过的通用纠正', null, 'negative'],
  ['preference_confirmed', '确认推断的偏好', '偏好沿用', 'positive'],
  ['inference_confirmed', '证实推断', '意图推断', 'positive'],
  ['answered_question', '回答问题并推进', '意图澄清', 'positive'],
  ['proposal_adopted', '采纳主动建议', '主动建议', 'positive'],
  ['bigger_delegation', '交出更大的事', '托付程度', 'positive'],
  ['approved', '明确认可', '质量提升', 'positive'],
  ['proceeded', '接受并推进', '弱正向', 'positive'],
].map(([id, label, assessment, polarity]) => [id, Object.freeze({ label, assessment, polarity })])));
export const ROLES = ['main', 'attribution', 'learning', 'consolidation', 'verification', 'script_writer', 'answer_review'];
// Keep old exposure and call records readable after removing a runtime role.
const RECORDED_ROLES = [...ROLES, 'improvement'];
export const IMMUTABLE_KINDS = new Set(['tree_cognition_receipts', 'tree_cognition_changes', 'tree_item_versions', 'tree_summaries', 'tree_change_events', 'tree_receipts', 'tree_methods', 'tree_supplements']);

// Minimum persisted contracts. Role-specific output schemas live in B2 and
// cannot add authority fields to model output. Stored extension fields are host-owned.
export const RECORD_FIELDS = Object.freeze({
  tree_episode_events: 'seq turnId nodeIds',
  tree_episode_tasks: 'kind status cutoff',
  tree_episode_state: 'seq cursor',
  tree_cognition_receipts: 'fingerprint result evidence',
  tree_cognition_changes: 'seq rootId origin',
  tree_meta: 'schemaVersion userId rootNodeId treeRevision lastEventOrdinal',
  tree_nodes: 'parentId name status statusOrigin sourceRefs lastOwnTurnAt lastSummaryWatermark',
  tree_turns: 'sessionId nativeTurn logicalTurnId userSourceRefs sourceRefs nodeIds status startedAt',
  tree_links: 'turnId nodeId assignmentRevision active sourceRefs',
  tree_summaries: 'nodeId version oneLine body throughTurnIds sourceRefs previousVersion',
  tree_items: 'kind nodeId activeVersion lifecycle validation userProtected originNodeId',
  tree_item_versions: 'itemId version content sourceKind sourceRefs reason',
  tree_methods: 'itemId version short long scripts hooks expectation evaluation',
  tree_supplements: 'itemId version target scopeNodeId traitEvidence universalStopgap',
  tree_parameters: 'name scopeNodeId value sourceRefs actor',
  tree_exposures: 'invocationId role nodeIds itemVersions summaryVersions renderedHash treeRevision modelSessionId boundaryIndex',
  tree_learning_sessions: 'nodeId sessionId contextEpoch appendSeq sourceWatermark appliedChangeOrdinal estimateTokens',
  tree_jobs: 'kind scopeKey inputHash inputRevisionSet status',
  tree_invocations: 'jobId role nativeSessionId ordinal modelConfigHash promptHash inputHash allowedTools state',
  tree_signals: 'eventId subjectRefs dimension subitem category polarity evidenceKind sourceRefs nodeIds confidence',
  tree_episodes: 'signalIds beforeRefs reactionRefs resolutionRefs nodeIds state start',
  tree_clusters: 'category polarity epoch episodeIds status methodIds reviewWatermark recurrenceCount',
  tree_repairs: 'producerRole stage type sourceSignalIds nodeIds reason requestId',
  tree_change_events: 'ordinal commandType actor entityIds beforeVersions afterVersions sourceRefs receiptId',
  tree_hooks: 'hookId methodId version scopeNodeId moment conditions action message enabled',
  tree_hook_runs: 'logicalTurnId eventKey hookId version scopeEpoch inputHash result continuationCycle observedAt',
  tree_script_artifacts: 'scriptId methodId version language entry files argSchema dryRunSupport buildRunId activationState',
  tree_script_runs: 'runId methodVersion nodeEpoch workspaceIdentity policyHash snapshotId argvHash state',
  tree_snapshots: 'snapshotId workspaceIdentity manifestHash commitId reason coverage restoreState',
  tree_reports: 'category fingerprint step problem evidenceRefs whyUniversal stopgapIds suggestedFix status exportAudit',
  tree_metric_windows: 'scope fromOrdinal toOrdinal observations numerators denominators missing algorithmVersion',
  tree_receipts: 'requestId inputHash result revisions eventIds',
});
export function validateRef(ref) {
  shape(ref, ['sessionId', 'seq', 'sha256'], ['messageId']);
  text(ref.sessionId, 'sessionId', 512); integer(ref.seq, 'seq', 0);
  if (!/^[a-f0-9]{64}$/.test(ref.sha256)) fail('INVALID_SOURCE', 'Source must have an exact SHA-256');
  if (ref.messageId !== undefined) text(ref.messageId, 'messageId', 512);
}
export function sourceRefs(refs, resolveSource, { user = false, required = true } = {}) {
  array(refs, 'sourceRefs', 20); if (required && !refs.length) fail('SOURCE_REQUIRED', 'Immutable source evidence required');
  let human = false;
  for (const ref of refs) {
    validateRef(ref); const source = resolveSource(ref);
    if (!source || source.then || source.sha256 !== ref.sha256) fail('SOURCE_CHANGED', 'Source cannot be verified synchronously');
    human ||= source.role === 'user' && source.origin === 'user';
  }
  if (user && !human) fail('USER_SOURCE_REQUIRED', 'User-expressed content requires an actual human source, not a program message');
  return jsonClone(refs);
}
export function validateMethodLink(record) {
  if (!Object.hasOwn(record, 'servesItemId')) fail('METHOD_TARGET_REQUIRED', 'Method requires servesItemId for the fact or understanding it serves');
  if (!Object.hasOwn(record, 'extra')) fail('METHOD_EXTRA_REQUIRED', 'Method requires extra to describe the added steps, format, tool or timing');
  text(record.servesItemId, 'servesItemId', 512);
  shape(record.extra, ['kind', 'text']);
  oneOf(record.extra.kind, ['steps', 'format', 'tool', 'timing'], 'extra.kind');
  text(record.extra.text, 'extra.text', 200);
}
export function recordedItemReads(exposure) {
  return [...new Map([...(exposure.methodReadVersions ?? []), ...(exposure.itemReadVersions ?? [])]
    .map(ref => [canonicalJson(ref), ref])).values()];
}
export function validateSignalSubject(subject) {
  if (subject?.kind === 'source') {
    shape(subject, ['kind', 'ref', 'quote']);
    validateRef(subject.ref);
    text(subject.quote, 'subject quote', 512);
  } else {
    shape(subject, ['kind', 'id']);
    oneOf(subject.kind, ['item', 'goal'], 'subject kind');
    text(subject.id, 'subject id', 512);
  }
}
function validateMeasurementSignal(record) {
  shape(record, ['id', 'format', 'category', 'assessment', 'polarity', 'sourceRefs', 'nodeId', 'turnId', 'subject'],
    ['revision', 'createdAt', 'updatedAt']);
  const label = Object.hasOwn(MEASUREMENT_LABELS, record.category) && MEASUREMENT_LABELS[record.category];
  if (!label || label.behavior) fail('INVALID_FIELD', 'Invalid language signal category');
  oneOf(record.assessment, label.assessments, 'assessment');
  oneOf(record.polarity, [label.polarity], 'polarity');
  validateSignalSubject(record.subject);
  if (array(record.sourceRefs, 'sourceRefs', 1).length !== 1) fail('SOURCE_REQUIRED', 'A signal needs one user message');
  validateRef(record.sourceRefs[0]);
  for (const field of ['id', 'nodeId', 'turnId']) text(record[field], field, 512);
  return record;
}
function validateAssessmentSignal(record) {
  shape(record, ['id', 'format', 'category', 'assessment', 'polarity', 'sourceRefs', 'nodeId', 'turnId'], ['revision', 'createdAt', 'updatedAt']);
  oneOf(record.format, [ASSESSMENT_SIGNAL_FORMAT], 'signal format');
  oneOf(record.category, Object.keys(CATEGORIES), 'category');
  const { assessment, polarity } = CATEGORIES[record.category];
  oneOf(record.assessment, record.category === 'pull_back' ? Object.values(PULL_BACK_ASSESSMENTS) : [assessment], 'assessment');
  oneOf(record.polarity, [polarity], 'polarity');
  if (array(record.sourceRefs, 'sourceRefs', 1).length !== 1) fail('SOURCE_REQUIRED', 'An assessment signal needs exactly one user message');
  validateRef(record.sourceRefs[0]);
  for (const field of ['id', 'nodeId', 'turnId']) text(record[field], field, 512);
  return record;
}
export function validateRecord(kind, record) {
  if (!Object.hasOwn(RECORD_FIELDS, kind)) fail('UNKNOWN_KIND', `Unknown tree record kind ${kind}`);
  if (kind === 'tree_signals' && Object.hasOwn(record, 'format'))
    return record.format === MEASUREMENT_SIGNAL_FORMAT ? validateMeasurementSignal(record) : validateAssessmentSignal(record);
  if (RECORD_FIELDS[kind].split(' ').some(k => !Object.hasOwn(record, k))) fail('INVALID_RECORD', `Incomplete ${kind}`);
  text(record.id, 'id', 512);
  const lists = {
    tree_turns: ['nodeIds'], tree_summaries: ['throughTurnIds'], tree_methods: ['scripts', 'hooks'], tree_supplements: ['traitEvidence'],
    tree_exposures: ['nodeIds', 'itemVersions', 'summaryVersions'], tree_invocations: ['allowedTools'], tree_signals: ['subjectRefs', 'nodeIds'],
    tree_episodes: ['signalIds', 'beforeRefs', 'reactionRefs', 'resolutionRefs', 'nodeIds'], tree_clusters: ['episodeIds', 'methodIds'],
    tree_repairs: ['sourceSignalIds', 'nodeIds'], tree_change_events: ['entityIds', 'beforeVersions', 'afterVersions'], tree_hooks: ['conditions'],
    tree_script_artifacts: ['files'], tree_reports: ['evidenceRefs', 'stopgapIds', 'exportAudit'], tree_receipts: ['eventIds'],
  }[kind] ?? [];
  lists.forEach(k => array(record[k], k, 100000));
  const linkedMethod = kind === 'tree_methods' && (Object.hasOwn(record, 'servesItemId') || Object.hasOwn(record, 'extra'));
  if (linkedMethod) validateMethodLink(record);
  const objects = {
    tree_summaries: ['body'], tree_methods: ['expectation', 'evaluation'], tree_parameters: ['actor'], tree_jobs: ['inputRevisionSet'],
    tree_change_events: ['actor'], tree_script_artifacts: ['argSchema'], tree_snapshots: ['coverage'], tree_metric_windows: ['numerators', 'denominators'], tree_receipts: ['result', 'revisions'],
  }[kind] ?? [];
  for (const k of objects) {
    if (linkedMethod && k === 'expectation' && record[k] === null) continue;
    if (!record[k] || typeof record[k] !== 'object' || Array.isArray(record[k])) fail('INVALID_RECORD', `Invalid ${kind}.${k}`);
  }
  const identities = {
    tree_meta: ['userId', 'rootNodeId'], tree_turns: ['sessionId', 'logicalTurnId'], tree_links: ['turnId', 'nodeId'], tree_summaries: ['nodeId'],
    tree_items: ['nodeId', 'originNodeId'], tree_item_versions: ['itemId', 'reason'], tree_methods: ['itemId'], tree_supplements: ['itemId', 'scopeNodeId'],
    tree_parameters: ['scopeNodeId'], tree_exposures: ['invocationId', 'role', 'renderedHash', 'modelSessionId'], tree_learning_sessions: ['nodeId', 'sessionId'],
    tree_jobs: ['kind', 'scopeKey', 'inputHash', 'status'], tree_invocations: ['jobId', 'role', 'nativeSessionId', 'modelConfigHash', 'promptHash', 'inputHash', 'state'],
    tree_signals: ['eventId', 'dimension', 'subitem'], tree_episodes: ['state', 'start'], tree_clusters: ['category', 'polarity', 'status'],
    tree_repairs: ['producerRole', 'stage', 'type', 'reason', 'requestId'], tree_change_events: ['commandType', 'receiptId'],
    tree_hooks: ['hookId', 'methodId', 'scopeNodeId', 'moment', 'action'], tree_hook_runs: ['logicalTurnId', 'eventKey', 'hookId', 'inputHash', 'observedAt'],
    tree_script_artifacts: ['scriptId', 'methodId', 'language', 'entry', 'buildRunId', 'activationState'], tree_script_runs: ['runId', 'policyHash', 'snapshotId', 'argvHash', 'state'],
    tree_snapshots: ['snapshotId', 'manifestHash', 'commitId', 'reason'], tree_reports: ['category', 'fingerprint', 'step', 'problem', 'whyUniversal', 'suggestedFix', 'status'],
    tree_metric_windows: ['algorithmVersion'], tree_receipts: ['requestId', 'inputHash'],
  }[kind] ?? [];
  identities.forEach(k => text(record[k], k, k === 'problem' || k === 'whyUniversal' || k === 'suggestedFix' || k === 'reason' ? 20000 : 512));
  if (kind === 'tree_turns') { integer(record.nativeTurn, 'nativeTurn', 0); oneOf(record.status, ['open', 'settled', 'interrupted', 'failed'], 'turn status'); }
  if (kind === 'tree_links') { integer(record.assignmentRevision, 'assignmentRevision'); if (typeof record.active !== 'boolean') fail('INVALID_RECORD', 'Link active must be boolean'); }
  if (kind === 'tree_jobs') oneOf(record.status, ['queued', 'prepared', 'submitted', 'result_received', 'validated', 'committed', 'failed', 'unknown', 'invalid_output', 'stale', 'cancelled'], 'job status');
  if (kind === 'tree_exposures') {
    oneOf(record.role, RECORDED_ROLES, 'role'); integer(record.treeRevision, 'treeRevision'); integer(record.boundaryIndex, 'boundaryIndex', 0);
    if (record.backgroundNodeIds !== undefined) array(record.backgroundNodeIds, 'backgroundNodeIds', 100000).forEach(id => text(id, 'background node id', 512));
    if (record.components !== undefined) {
      integer(record.bytes, 'background bytes', 0);
      for (const component of array(record.components, 'background components', 100000)) {
        shape(component, ['key', 'version', 'textHash']);
        text(component.key, 'component key', 512); text(component.version, 'component version', 512);
        if (!/^[a-f0-9]{64}$/.test(component.textHash)) fail('INVALID_RECORD', 'A background component requires a SHA-256 fingerprint');
      }
    }
    for (const field of ['itemVersions', 'itemReadVersions', 'truncatedItemVersions', 'methodInstructions']) {
      if (record[field] === undefined) continue;
      for (const ref of array(record[field], field, 100000)) {
        shape(ref, field === 'methodInstructions' ? ['itemId', 'version', 'kind'] : ['itemId', 'version']);
        text(ref.itemId, 'itemId', 512); integer(ref.version, 'item version');
        if (field === 'methodInstructions') oneOf(ref.kind, ['short', 'long'], 'method instruction kind');
      }
    }
    for (const ref of record.summaryVersions) { shape(ref, ['nodeId', 'version']); text(ref.nodeId, 'nodeId', 512); integer(ref.version, 'summary version'); }
  }
  if (kind === 'tree_invocations') oneOf(record.role, RECORDED_ROLES, 'role');
  if (kind === 'tree_hooks' && typeof record.enabled !== 'boolean') fail('INVALID_RECORD', 'Hook enabled must be boolean');
  if (kind === 'tree_meta') { integer(record.schemaVersion, 'schemaVersion'); integer(record.treeRevision, 'treeRevision'); integer(record.lastEventOrdinal, 'lastEventOrdinal', 0); }
  if (kind === 'tree_change_events') integer(record.ordinal, 'ordinal');
  for (const field of ['sourceRefs', 'userSourceRefs']) if (record[field] !== undefined) array(record[field], field).forEach(validateRef);
  if (kind === 'tree_nodes') { text(record.name, 'name', 200); oneOf(record.status, STATUSES, 'status'); oneOf(record.statusOrigin, ['user', 'model', 'cascade'], 'statusOrigin'); }
  if (kind === 'tree_items') {
    oneOf(record.kind, ['fact', 'understanding', 'method', 'supplement'], 'item kind');
    oneOf(record.lifecycle, ['draft', 'active', 'subsumed', 'withdrawn', 'changed', 'invalid'], 'lifecycle');
    oneOf(record.validation, ['unverified', 'supported', 'refuted'], 'validation');
    if (typeof record.userProtected !== 'boolean') fail('INVALID_RECORD', 'User protection must be boolean');
    if (record.activeVersion !== null) integer(record.activeVersion, 'activeVersion');
    if (['active', 'subsumed'].includes(record.lifecycle) && record.activeVersion === null) fail('INVALID_RECORD', 'Active or subsumed items need a version');
    if (record.lifecycle === 'subsumed') {
      text(record.subsumedBy, 'subsumedBy', 512);
      if (record.id === record.subsumedBy) fail('INVALID_RECORD', 'An item cannot subsume itself');
    } else if (record.subsumedBy != null) fail('INVALID_RECORD', 'Only a subsumed item has a subsuming item');
  }
  if (kind === 'tree_item_versions') oneOf(record.sourceKind, ['user_expressed', 'assistant_inferred', 'unknown'], 'sourceKind');
  if (kind === 'tree_supplements') oneOf(record.target, ['learning', 'attribution', 'consolidation'], 'supplement target');
  if (kind === 'tree_parameters') { oneOf(record.name, ['retentionDays', 'leaveTimeoutHours'], 'parameter'); integer(record.value, record.name, 1, record.name === 'retentionDays' ? 365 : 168); }
  if (kind === 'tree_signals') { oneOf(record.category, [...LEGACY_CATEGORIES, ...Object.keys(MEASUREMENT_LABELS)], 'category'); oneOf(record.polarity, ['negative', 'weak', 'strong'], 'polarity'); oneOf(record.evidenceKind, ['language', 'ui', 'program'], 'evidenceKind'); }
  if (record.version !== undefined) integer(record.version, 'version');
  return record;
}

export function validateShort(value) {
  shape(value, ['situation', 'action', 'basis', 'notApplicable']);
  for (const key of Object.keys(value)) text(value[key], key, 200, true);
  if (count(Object.values(value).join('')) > 200) fail('CONTENT_LIMIT', 'Short text exceeds 200 codepoints');
}
export function validateLong(value) {
  shape(value, ['name', 'description', 'whenToUse', 'steps', 'pitfalls', 'verify']);
  text(value.name, 'name', 80); text(value.description, 'description', 60);
  for (const key of ['whenToUse', 'steps', 'pitfalls', 'verify']) text(value[key], key, 2000, true);
  if (count(value.whenToUse + value.steps + value.pitfalls + value.verify) > 2000) fail('CONTENT_LIMIT', 'Long text exceeds 2000 codepoints');
}
