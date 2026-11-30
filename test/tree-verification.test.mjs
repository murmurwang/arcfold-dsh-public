import test from 'node:test';
import assert from 'node:assert/strict';
import { learningFixture, emptyVerification } from './fixtures/tree-learning/helpers.mjs';
import { historicalSupplement, method } from './fixtures/tree-domain/helpers.mjs';
import { VerificationService } from '../src/tree/verification.mjs';
import { digest } from '../src/tree/contracts.mjs';
import { ItemService } from '../src/tree/items.mjs';

function verifier(f) { return new VerificationService({ repository: f.repo, experience: f.experience, contextBuilder: f.builder, jobs: f.jobs, modelConfig: f.config }); }
async function correctionFixture(t, kind = 'understanding', protectedItem = false) {
  const f = learningFixture(t), a = f.create('原目标'), b = f.create('独立目标');
  const removed = await f.turn(a, '待移走的原话'), retained = await f.turn(a, '仍在此目标的独立依据');
  const service = new ItemService({ repository: f.repo, resolveSource: f.resolveSource, context: () => f.context });
  f.asModel('learning', [a]); const refs = [...removed.userSourceRefs, ...retained.userSourceRefs];
  const proposals = { understandings: [], methods: [], supplements: [] };
  if (kind === 'understanding') proposals.understandings.push({ content: '合成待复核认识', source: 'assistant_inferred', sourceRefs: refs });
  if (kind === 'method') proposals.methods.push(method(refs));
  const id = kind === 'supplement' ? historicalSupplement(f.repo, a, refs)
    : Object.values(service.commitLegacyProposal(f.cmd({ nodeId: a, ...proposals })).result).flatMap(r => r.itemIds ?? [])[0];
  assert.ok(id);
  f.asUser(); if (protectedItem) service.confirm(f.cmd({ itemId: id, version: 1 }, f.expected('tree_items', id)));
  const beforeAssignment = service.item(id);
  const version = f.repo.get('tree_items', id).activeVersion, old = f.repo.get('tree_item_versions', digest(['item_version', id, version]));
  f.tree.correctAssignment(f.cmd({ turnId: removed.id, nodeIds: [b], sourceRefs: [] }, f.expected('tree_turns', removed.id)));
  const intent = f.repo.list('tree_jobs', j => !j.role && j.kind === 'verification' && j.input.itemId === id)[0];
  const v = verifier(f), job = kind === 'supplement' ? null : v.enqueueCorrection(intent);
  return { ...f, a, b, removed, retained, itemId: id, beforeAssignment, old, intent, v, job };
}
function completeCorrection(f, output) {
  f.jobs.prepare(f.job.id); f.jobs.submit(f.job.id);
  const invocation = f.jobs.admitInvocation(f.job.id, { turn: 1, step: 1, stepStartSeq: 1, requestHash: digest(['synthetic-source-review', f.job.inputHash]), allowedTools: [] });
  f.jobs.invocationResult(invocation.id, { state: 'result_received', resultHash: digest(output) });
  f.jobs.receive(f.job.id, { message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(output) }] }, nativeLogRef: 'synthetic-source-review#1', eventsHash: digest(output) });
  const validated = f.jobs.validate(f.job.id);
  return validated.status === 'validated' ? f.jobs.commit(f.job.id, (result, ctx) => f.v.applyResult(result, ctx)) : validated;
}
function sourceDisposition(f, op = 'support') { return { ...emptyVerification(), operations: [{ op, targetId: f.itemId, targetVersion: f.old.version, stage: 'none', reason: '合成：剩余依据足够支持原内容', evidence: f.job.input.sources.map(s => s.id), detail: {} }] }; }

test('assignment source recheck preserves independent method evidence and whole bundles without claiming effectiveness', async t => {
  const f = await correctionFixture(t, 'method');
  assert.deepEqual(f.job.input.sources.map(s => s.ref), f.retained.userSourceRefs);
  assert.equal(f.builder.activeItems([f.a]).length, 0);
  f.repo.command('fixtureDisabledHook', f.cmd({}), { kind: 'program', id: 'fixture' }, () => {
    const hook = f.repo.list('tree_hooks', h => h.methodId === f.itemId)[0];
    f.repo.save('tree_hooks', { ...hook, enabled: false, manuallyDisabled: true }, hook.revision);
    return {};
  });
  const done = completeCorrection(f, sourceDisposition(f)); assert.equal(done.status, 'committed');
  const item = f.repo.get('tree_items', f.itemId), current = f.repo.get('tree_item_versions', digest(['item_version', item.id, 2]));
  assert.equal(item.stale, false); assert.equal(item.validation, 'unverified'); assert.deepEqual(current.sourceRefs, f.retained.userSourceRefs);
  assert.deepEqual(f.repo.get('tree_item_versions', f.old.id), f.old);
  assert.equal(f.builder.activeItems([f.a]).length, 1);
  assert.deepEqual(current.content.sourceRefs, f.retained.userSourceRefs);
  const hooks = f.repo.list('tree_hooks', h => h.methodId === f.itemId && h.version === 2);
  assert.equal(hooks.find(h => h.manuallyDisabled).enabled, false);
  assert.ok(f.repo.list('tree_hooks', h => h.methodId === f.itemId && h.version === 1).every(h => !h.enabled));
  assert.equal(f.repo.list('tree_repairs').length, 0);
  assert.equal(f.v.enqueueCorrection(f.intent).id, f.job.id);
});

test('assignment correction keeps the archived supplement and does not start a reader for it', async t => {
  const f = await correctionFixture(t, 'supplement');
  const bundleId = digest(['supplement', f.itemId, f.old.version]);
  const bundle = f.repo.get('tree_supplements', bundleId);
  assert.equal(f.intent, undefined);
  assert.ok(bundle);
  assert.equal(f.repo.list('tree_jobs', job => job.role === 'verification').length, 0);
  assert.deepEqual(f.repo.get('tree_items', f.itemId), f.beforeAssignment);
  assert.deepEqual(f.repo.get('tree_item_versions', f.old.id), f.old);
  assert.deepEqual(f.repo.get('tree_supplements', bundleId), bundle);
  assert.equal(f.builder.activeItems([f.a]).length, 0);
});

test('assignment source recheck refuses empty, effect, protected-change and wrong-kind results', async t => {
  const variants = ['empty', 'protected', 'wrong_kind', 'removed_evidence'];
  for (const variant of variants) await t.test(variant, async t => {
    const f = await correctionFixture(t, 'understanding', variant === 'protected'); let output = sourceDisposition(f);
    if (variant === 'empty') output = emptyVerification();
    if (variant === 'effect') output.missed = [{ what: '冒称模型漏做', evidence: output.operations[0].evidence }];
    if (variant === 'wrong_kind') { const replacement = method([]); delete replacement.sourceRefs; replacement.sourceIds = output.operations[0].evidence; output.operations[0] = { ...output.operations[0], op: 'rewrite', detail: { replacement } }; }
    if (variant === 'removed_evidence') output.operations[0].evidence = [f.resolveSource(f.removed.userSourceRefs[0]).id];
    assert.equal(completeCorrection(f, output).status, 'invalid_output'); assert.equal(f.repo.get('tree_items', f.itemId).stale, true);
    assert.equal(f.v.enqueueCorrection(f.intent).id, f.job.id, 'Rejected output cannot create a paid retry');
    assert.equal(f.repo.list('tree_exposures', e => e.kind === 'source_recheck').length, 0);
  });
  await t.test('effect claims are dropped and only the one disposition applies', async t => {
    const f = await correctionFixture(t, 'understanding', false), output = sourceDisposition(f);
    output.missed = [{ what: '冒称模型漏做', evidence: output.operations[0].evidence }];
    assert.equal(completeCorrection(f, output).status, 'committed');
    assert.equal(f.repo.list('tree_repairs', r => r.type === 'missed').length, 0);
    assert.equal(f.repo.list('tree_exposures', e => e.kind === 'source_recheck').length, 1);
  });
});

test('protected source recheck records a pending question, keeps content inactive and never fabricates main exposure', async t => {
  const f = await correctionFixture(t, 'understanding', true), output = { ...emptyVerification(), probes: [{ itemId: f.itemId, itemVersion: f.old.version, what: '剩余依据不足，需用户核对范围。', evidence: f.job.input.sources.map(s => s.id) }] };
  assert.equal(completeCorrection(f, output).status, 'committed');
  const item = f.repo.get('tree_items', f.itemId); assert.equal(item.stale, true); assert.equal(item.sourceReview.status, 'needs_evidence');
  assert.equal(item.activeVersion, f.old.version); assert.deepEqual(f.repo.get('tree_item_versions', f.old.id), f.old);
  assert.equal(f.builder.activeItems([f.a]).length, 0); assert.equal(f.repo.list('tree_exposures', e => e.role === 'main').length, 0);
});

test('unknown source review stays owned without resending; a concurrent assignment rejects late adoption', async t => {
  const f = await correctionFixture(t); f.jobs.prepare(f.job.id); f.jobs.submit(f.job.id); f.jobs.transition(f.job.id, 'unknown');
  assert.equal(f.v.enqueueCorrection(f.intent).status, 'unknown');
  f.asUser(); f.tree.correctAssignment(f.cmd({ turnId: f.retained.id, nodeIds: [f.b], sourceRefs: [] }, f.expected('tree_turns', f.retained.id)));
  f.jobs.receive(f.job.id, { message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify(sourceDisposition(f)) }] }, nativeLogRef: 'synthetic-late#1', eventsHash: digest('late') });
  assert.equal(f.jobs.validate(f.job.id).status, 'stale'); assert.deepEqual(f.repo.get('tree_item_versions', f.old.id), f.old);
});
