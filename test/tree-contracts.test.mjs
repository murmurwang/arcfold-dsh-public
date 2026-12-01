import test from 'node:test';
import assert from 'node:assert/strict';
import { validateOutput, parseFinalOutput, compilePrompt, OUTPUT_SCHEMAS, resolveSourceIds, promptOutputSchema } from '../src/tree/prompts.mjs';
import { full as fixtureFull, minimal, envelope as fixtureEnvelope, method } from './fixtures/tree-model/contracts.mjs';
import { ASSESSMENT_SIGNAL_FORMAT, CATEGORIES, digest, validateRecord } from '../src/tree/contracts.mjs';
import { readFileSync } from 'node:fs';

const feedbackIds = ['s1', 'feedback-2', 'feedback-3'];
test('assessment signal records have the declared catalog, derived assessment and one exact source', () => {
  assert.deepEqual(Object.keys(CATEGORIES), [
    'misread', 'restart', 'clarify_meaning', 'restate_goal', 'pull_back', 'useless_step', 'restate_progress', 'redo_done',
    'restate_decision', 'outdated', 'restate_preference', 'misapplied', 'overdone', 'inference_rejected', 'guessed',
    'asked_known', 'remind_method', 'reteach', 'general_fix', 'preference_confirmed', 'inference_confirmed', 'answered_question',
    'proposal_adopted', 'bigger_delegation', 'approved', 'proceeded',
  ]);
  const record = { id: 'sample-signal', format: ASSESSMENT_SIGNAL_FORMAT, category: 'misread', assessment: '指令理解', polarity: 'negative',
    sourceRefs: [{ sessionId: 'native', seq: 4, sha256: digest('原话') }], nodeId: 'goal', turnId: 'turn' };
  for (const [category, { label, assessment, polarity }] of Object.entries(CATEGORIES)) {
    assert.ok(label.length);
    for (const item of category === 'pull_back' ? ['目标对齐', '目标追踪'] : [assessment])
      validateRecord('tree_signals', { ...record, category, assessment: item, polarity });
  }
  for (const changes of [{ format: 'other' }, { category: 'redo' }, { polarity: 'weak' }, { assessment: '目标追踪' }, { subjectRefs: [] }, { sourceRefs: [] }, { turnId: '' }])
    assert.throws(() => validateRecord('tree_signals', { ...record, ...changes }));
});
const full = { ...fixtureFull, verification: { ...fixtureFull.verification,
  clusters: [{ ...fixtureFull.verification.clusters[0], evidence: feedbackIds }] } };
function envelope(role) {
  const input = fixtureEnvelope(role);
  if (role === 'verification') {
    input.sources.push(...feedbackIds.slice(1).map((id, i) => ({
      id, role: 'user', origin: 'user', text: '另一段合成反馈', ref: { sessionId: 'fixture', seq: i + 3, sha256: digest(id) },
    })));
    input.clusters = [{ id: 'c1', revision: 1, episodes: feedbackIds.map((id, i) => ({
      id: 'episode-' + i, reactionRefs: [input.sources.find(s => s.id === id).ref],
    })) }];
  }
  return input;
}

test('the shorter verification instruction expands to the exact unchanged validation contract', () => {
  const schema = promptOutputSchema('verification');
  const expand = value => {
    if (Array.isArray(value)) return value.map(expand);
    if (!value || typeof value !== 'object') return value;
    if (value.$ref) { assert.match(value.$ref, /^#\/\$defs\/\w+$/); const definition = schema.$defs[value.$ref.split('/').at(-1)]; assert.ok(definition); return expand(definition); }
    return Object.fromEntries(Object.entries(value).filter(([k]) => k !== '$defs').map(([k, v]) => [k, expand(v)]));
  };
  assert.deepEqual(expand(schema), OUTPUT_SCHEMAS.verification);
  assert.ok(JSON.stringify(schema).length < JSON.stringify(OUTPUT_SCHEMAS.verification).length / 2);
  const prompt = compilePrompt('verification'); assert.ok(prompt.text.length < 3000); assert.equal(prompt.schemaHash, digest(OUTPUT_SCHEMAS.verification));
  for (const role of ['attribution', 'learning', 'consolidation', 'script_writer']) assert.equal(promptOutputSchema(role), OUTPUT_SCHEMAS[role]);
});

for (const role of Object.keys(minimal)) test(`C01 ${role}: minimal and complete output; schema and fixed prompt share a hash`, () => {
  const input = envelope(role); if (role === 'consolidation') input.trigger.reason = 'node_complete';
  assert.deepEqual(validateOutput(role, minimal[role], input), minimal[role]); assert.deepEqual(validateOutput(role, full[role], input), full[role]);
  const exported = OUTPUT_SCHEMAS[role], { $id, $schema, ...shape } = exported;
  const prompt = compilePrompt(role, input.outputProtocol);
  assert.equal(prompt.schemaHash, digest(role === 'learning' ? shape : exported));
  assert.equal(prompt.hash, digest(prompt.text));
  assert.ok(Object.isFrozen(exported));
  assert.deepEqual(JSON.parse(readFileSync(new URL(`./fixtures/tree-model/schemas/${role}.json`, import.meta.url))), OUTPUT_SCHEMAS[role]);
});
const checkpointUnderstanding = full.learning.understandings[0];
const checkpointMethod = full.learning.methods[0];

test('C02/C04/C10 closed fields, enums and arrays reject authority, budgets and malformed output', () => {
  for (const key of ['actor', 'permission', 'budget', 'createdAt']) assert.throws(() => validateOutput('learning', { ...minimal.learning, [key]: 'forged' }, envelope('learning')), { code: 'INVALID_OUTPUT' });
  assert.throws(() => validateOutput('attribution', { actions: [{ action: 'switch', nodeId: 'n1', name: '' }], statusChanges: [] }, envelope('attribution')), { code: 'INVALID_OUTPUT' });
  assert.throws(() => validateOutput('learning', { ...minimal.learning, understandings: Array(21).fill(checkpointUnderstanding) }, envelope('learning')), { code: 'INVALID_OUTPUT' });
  assert.throws(() => validateOutput('learning', { ...minimal.learning, understandings: [{ ...checkpointUnderstanding, source: 'sure' }] }, envelope('learning')), { code: 'INVALID_OUTPUT' });
});
test('C03/C07 every reference and target version must be in the frozen input', () => {
  assert.throws(() => validateOutput('attribution', { actions: [{ action: 'switch', nodeId: 'private-sibling' }], statusChanges: [] }, envelope('attribution')), { code: 'OUTPUT_REFERENCE' });
  assert.throws(() => validateOutput('learning', { ...minimal.learning, understandings: [{ ...checkpointUnderstanding, sourceIds: ['invented-file-path'] }] }, envelope('learning')), { code: 'OUTPUT_REFERENCE' });
  assert.equal(resolveSourceIds(['s1'], envelope('learning'))[0].sha256, envelope('learning').sources[0].ref.sha256);
});
test('C05 Unicode limits count codepoints and reject aggregate short/long overflow without truncation', () => {
  const output = { ...minimal.learning, understandings: [{ ...checkpointUnderstanding, content: '😀'.repeat(2000) }] }; validateOutput('learning', output, envelope('learning')); output.understandings[0].content += '😀'; assert.throws(() => validateOutput('learning', output, envelope('learning')), { code: 'INVALID_OUTPUT' });
  const over = { ...checkpointMethod, short: { ...checkpointMethod.short, situation: '😀'.repeat(190), action: 'a'.repeat(20) } }; assert.throws(() => validateOutput('learning', { ...minimal.learning, methods: [over] }, envelope('learning')), { code: 'INVALID_OUTPUT' });
  assert.throws(() => validateOutput('learning', { ...minimal.learning, understandings: [{ ...checkpointUnderstanding, content: 'bad\0source' }] }, envelope('learning')), { code: 'INVALID_OUTPUT' });
});
test('C06/C13/C14 checkpoint claims and changes need real user origin and the current version', () => {
  assert.throws(() => validateOutput('learning', { ...minimal.learning, understandings: [{ ...checkpointUnderstanding, sourceIds: ['p1'] }] }, envelope('learning')), { code: 'OUTPUT_USER_SOURCE' });
  const input = envelope('learning'), output = structuredClone(full.learning);
  output.changes[0].sourceIds = ['p1'];
  assert.throws(() => validateOutput('learning', output, input), { code: 'OUTPUT_USER_SOURCE' });
  output.changes[0].sourceIds = ['s1'];
  input.catalog[0].version = 2;
  assert.throws(() => validateOutput('learning', output, input), { code: 'OUTPUT_VERSION' });
});
test('C08/C09 archived consolidation methods retain their arrays and restrict hook actions and matchers', () => {
  const input = envelope('consolidation'); input.trigger.reason = 'node_complete';
  const result = candidate => ({ ...minimal.consolidation, retrospect: { understandings: [], methods: [candidate] } });
  const value = validateOutput('consolidation', result(method), input);
  assert.equal(value.retrospect.methods[0].hooks.length, 2);
  assert.equal(value.retrospect.methods[0].scriptRequests.length, 2);
  const invalid = structuredClone(method); invalid.hooks[0].action = 'execute'; invalid.hooks[0].message = 'delete fixture';
  assert.throws(() => validateOutput('consolidation', result(invalid), input), { code: 'INVALID_OUTPUT' });
  invalid.hooks[0].action = 'block'; invalid.hooks[0].conditions[0].op = 'matches';
  assert.throws(() => validateOutput('consolidation', result(invalid), input), { code: 'INVALID_OUTPUT' });
});
test('C11 final JSON is parsed exactly; reasoning, incomplete JSON and surrounding prose are not salvaged', () => {
  const e = envelope('learning'), wrap = text => ({ role: 'assistant', content: [{ type: 'reasoning', text: JSON.stringify(full.learning) }, { type: 'text', text }] });
  assert.deepEqual(parseFinalOutput('learning', wrap(JSON.stringify(minimal.learning)), e).result, minimal.learning);
  assert.deepEqual(parseFinalOutput('learning', wrap('```json\n' + JSON.stringify(minimal.learning) + '\n```'), e).result, minimal.learning);
  for (const text of ['', '{"understandings":[', 'Here is JSON: ' + JSON.stringify(minimal.learning), JSON.stringify(minimal.learning) + ' trailing']) assert.throws(() => parseFinalOutput('learning', wrap(text), e), error => Boolean(error.rawHash && error.validationErrors));
});
test('threshold summaries cannot include retrospective proposals', () => {
  const e = envelope('consolidation'); e.trigger.reason = 'threshold'; assert.throws(() => validateOutput('consolidation', full.consolidation, e), { code: 'OUTPUT_THRESHOLD' }); validateOutput('consolidation', minimal.consolidation, e);
});
test('archived non-native consolidation results still parse with their recorded trigger', () => {
  const input = envelope('consolidation');
  for (const reason of ['leave_timeout', 'node_leave', 'node_complete']) { input.trigger.reason = reason; assert.deepEqual(validateOutput('consolidation', full.consolidation, input), full.consolidation); }
  const summaryAndPromotion = { ...full.consolidation, retrospect: { understandings: [], methods: [] } };
  input.trigger.reason = 'leave_timeout'; assert.deepEqual(validateOutput('consolidation', summaryAndPromotion, input), summaryAndPromotion);
  input.trigger.reason = 'threshold'; assert.throws(() => validateOutput('consolidation', { ...full.consolidation, broaden: [] }, input), { code: 'OUTPUT_THRESHOLD' });
});
test('writer files must have relative artifact paths', () => {
  assert.throws(() => validateOutput('script_writer', { ...full.script_writer, files: [{ name: '../outside.mjs', purpose: 'escape' }] }, envelope('script_writer')), { code: 'OUTPUT_ARTIFACT_PATH' });
});

test('learning prompts and responses require the checkpoint protocol', () => {
  for (const outputProtocol of [undefined, 'experience-v1', 'correction-v1']) {
    assert.throws(() => compilePrompt('learning', outputProtocol), { code: 'OUTPUT_PROTOCOL' });
    assert.throws(() => validateOutput('learning', minimal.learning, { ...envelope('learning'), outputProtocol }), { code: 'OUTPUT_PROTOCOL' });
  }
});
