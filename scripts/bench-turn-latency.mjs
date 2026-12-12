import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import * as Files from '@deepseek-ai/dsh-tool-fs';
import * as Shell from '@deepseek-ai/dsh-shell-env';
import { SnapshotService } from '../src/tree/snapshots.mjs';
import { TreeRuntime } from '../src/tree/runtime.mjs';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { DeepSeekAdapter } from '@deepseek-ai/dsh-llm-deepseek';
import { bootstrapFixture } from '../test/fixtures/tree-integration/bootstrap.mjs';
import { active } from '../test/fixtures/tree-model/native.mjs';
import { checkpointResult } from '../test/fixtures/tree-learning/helpers.mjs';

const scenarios = ['short', 'history', 'tool', 'rewrite'];
const { values: options } = parseArgs({ options: {
  samples: { type: 'string', default: '30' }, scenario: { type: 'string', multiple: true, default: [] },
  output: { type: 'string' }, compare: { type: 'string' },
} });
const count = Number(options.samples);
assert.ok(Number.isSafeInteger(count) && count > 0, 'Provide a positive sample count');
assert.ok(options.output, 'Provide an output file with --output');
assert.ok(options.scenario.every(name => scenarios.includes(name)), 'Unknown scenario');
const selected = options.scenario.length ? options.scenario : scenarios;
const original = '请在回答里保留指定标题。';
const reply = '合成回答。';
const revised = '指定标题\n合成回答。';
const pass = { decision: 'pass' };
const elapsed = (from, to = performance.now()) => to - from;

// Startup measurement records are deduplicated by content, including elapsed
// milliseconds. Pin only those two values so the same restore cannot move
// the database event counter by one across otherwise identical runs.
const diagnostic = TreeRuntime.prototype.diagnostic;
TreeRuntime.prototype.diagnostic = function (kind, error, fields) {
  const isTiming = kind === 'recovery_timing' || kind === 'scan_timing';
  return diagnostic.call(this, kind, error, isTiming ? { ...fields, durationMs: 0 } : fields);
};

async function sample(scenario) {
  const cleanup = [];
  const test = { after(fn) { cleanup.push(fn); }, diagnostic() {} };
  const close = async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
  };
  let fixture, current, toolPending = false, toolCalls = 0;
  let root;
  const start = fixtureRoot => bootstrapFixture(test, ({ role, input, rewrite }) => {
    current?.requests.push({ role: rewrite ? 'rewrite' : role, offsetMs: elapsed(current.start) });
    if (role === 'attribution') {
      return { actions: [{ action: 'continue', nodeId: input.scope.nodeIds[0] }], statusChanges: [] };
    }
    if (role === 'learning') {
      const source = input.turns.flatMap(turn => turn.sources).find(source => source.text === original);
      return source ? checkpointResult({ facts: [{ content: original, source: 'user_expressed',
        nodeId: input.scope.nodeId, sourceIds: [source.id] }] }) : checkpointResult();
    }
    if (role === 'answer_review') {
      const item = input.items[0];
      return scenario === 'rewrite' && item ? { decision: 'fail', violations: [{ itemId: item.id,
        quote: reply, reason: '缺少指定标题。' }] } : pass;
    }
    if (rewrite) return revised;
    if (toolPending) {
      toolPending = false;
      return { tool: { id: 'benchmark-read-' + ++toolCalls, name: 'read', args: { file_path: join(fixture.workspace, 'synthetic.txt') } } };
    }
    return reply;
  }, { nativeModels: true, nativeHost: scenario === 'tool', fixtureRoot,
    beforeInstall(config) { config.learningExamplesAndAnswerReview = scenario === 'rewrite'; } });
  const open = resume => fixture.main('bench-turn', async owner => {
    if (scenario === 'tool') {
      await active(await owner.plugin(Shell, { dshHome: fixture.privateRoot }));
      await active(await owner.plugin(Files, { read: true, readImage: false, write: true, edit: true, applyPatch: false }));
    }
  }, resume);
  try {
    fixture = await start();
    root = fixture.root;
    if (scenario === 'tool') writeFileSync(join(fixture.workspace, 'synthetic.txt'), '固定的工具输出。');
    let agent = await open(false);
    if (scenario === 'history') {
      for (let step = 1; step <= 3; step++) {
        assert.equal((await fixture.turn(agent, `第 ${step} 段：` + '合成需求与限制。'.repeat(360))).status, 'settled');
      }
    }
    if (scenario === 'rewrite') {
      assert.equal((await fixture.turn(agent, original)).status, 'settled');
      assert.ok(fixture.runtime.learning.requestCompaction(fixture.repo.rootId()));
      await fixture.runtime.idle();
      assert.ok(fixture.repo.list('tree_item_versions').some(row => row.content === original));
    }
    if (scenario === 'rewrite' || scenario === 'history') {
      await close();
      fixture = await start(root);
      agent = await open(true);
    }

    const { ctx, runtime, repo } = fixture;
    await runtime.idle();
    const timed = (object, name, key) => {
      const method = object[name];
      object[name] = function (...args) {
        if (!current) return method.apply(this, args);
        const run = current, start = performance.now();
        const mark = () => {
          run.phases[key] = (run.phases[key] ?? 0) + elapsed(start);
          run.calls[key] = (run.calls[key] ?? 0) + 1;
        };
        try {
          const result = method.apply(this, args);
          if (result instanceof Promise) return result.finally(mark);
          mark();
          return result;
        } catch (error) {
          mark();
          throw error;
        }
      };
      cleanup.push(() => { object[name] = method; });
    };
    timed(runtime, 'prepareAdmitted', 'prepare');
    timed(runtime.builder, 'capture', 'contextCapture');
    timed(runtime, 'mainJob', 'mainJobLookup');
    timed(runtime.attribution, 'attribute', 'attribution');
    timed(runtime, 'freezeSession', 'sessionFlush');
    timed(SnapshotService.prototype, 'capture', 'workspaceSnapshot');
    timed(SnapshotService.prototype, 'stableScan', 'workspaceScan');
    timed(SnapshotService.prototype, 'saveGit', 'workspaceGit');
    timed(runtime.answerReview, 'review', 'review');
    timed(runtime.answerReview, 'rewrite', 'rewrite');
    const request = DeepSeekAdapter.prototype.request;
    DeepSeekAdapter.prototype.request = async function* (...args) {
      const run = current, start = performance.now();
      try { yield* request.apply(this, args); }
      finally {
        if (run) run.model.push([elapsed(run.start, start), elapsed(run.start)]);
      }
    };
    cleanup.push(() => { DeepSeekAdapter.prototype.request = request; });

    ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
      if (current && subject === agent && frame.type === 'chunk' &&
          frame.chunk.type === 'text-delta' && frame.chunk.text) {
        current.firstTextMs ??= elapsed(current.start);
        current.lastTextMs = elapsed(current.start);
      }
    });
    ctx.on('session/event', (session, event) => {
      if (!current || session !== agent.session) return;
      if (event.type === 'tool/call') current.toolStarted = performance.now();
      if (event.type === 'tool/result' && current.toolStarted !== undefined) {
        current.phases.tool = elapsed(current.toolStarted);
        current.tools.push([elapsed(current.start, current.toolStarted), elapsed(current.start)]);
      }
      if (event.type === 'turn/end') current.turnEndMs = elapsed(current.start);
    });

    async function measure(phase) {
      const prior = fixture.requests.length, eventOffset = agent.session.snapshotEvents().length;
      const message = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '请给出这次的回答。' }] });
      toolPending = scenario === 'tool';
      current = { phases: {}, calls: {}, requests: [], model: [], tools: [], start: performance.now() };
      agent.followup(message);
      await agent.whenIdle();
      const idleMs = elapsed(current.start);
      await runtime.idle();
      const { firstTextMs, lastTextMs, turnEndMs, phases, calls, requests, model, tools } = current;
      const settledMs = elapsed(current.start);
      current = null;
      assert.ok(firstTextMs > 0 && lastTextMs >= firstTextMs && turnEndMs >= lastTextMs);
      const events = agent.session.snapshotEvents().slice(eventOffset);
      const turns = repo.list('tree_turns', row => row.sessionId === agent.session.id);
      assert.equal(turns.at(-1).status, 'settled');
      assert.equal(events.findLast(event => event.type === 'assistant/message').data.message.content
        .filter(block => block.type === 'text').map(block => block.text).join('\n'), scenario === 'rewrite' ? revised : reply, JSON.stringify(requests));
      const toolResults = events.filter(event => event.type === 'tool/result');
      assert.equal(toolResults.length, scenario === 'tool' ? 1 : 0);
      assert.ok(toolResults.every(event => !event.data.message.isError), JSON.stringify(toolResults));
      assert.equal(requests.filter(request => request.role === 'rewrite').length, scenario === 'rewrite' ? 1 : 0);
      assert.equal(model.length, requests.length, 'Each loopback request must have a timed native adapter span');
      phases.model = unionDuration(model);
      phases.modelAndTool = unionDuration([...model, ...tools]);
      return { phase, firstTextMs, lastTextMs, turnEndMs, idleMs, settledMs, phases, calls, requests, model, tools,
        behavior: normalize({
          requests: fixture.requests.slice(prior).map(({ role, input, rewrite, body }) => ({ role, input, rewrite, body })),
          events: events.filter(event => ['turn/start', 'request/header', 'tool/call', 'tool/result', 'assistant/message', 'turn/end'].includes(event.type)),
          turns, exposures: repo.list('tree_exposures'), jobs: repo.list('tree_jobs'), invocations: repo.list('tree_invocations'),
          items: repo.list('tree_items'), versions: repo.list('tree_item_versions'),
          nodes: repo.list('tree_nodes'), links: repo.list('tree_links'), snapshots: repo.list('tree_snapshots'),
          diagnostics: repo.meta().runtimeDiagnostics,
        }, root) };
    }
    return [await measure('cold'), await measure('warm')];
  } finally {
    await close();
    if (root) rmSync(root, { recursive: true, force: true });
  }
}

function unionDuration(intervals) {
  let length = 0, end = 0;
  for (const [start, finish] of [...intervals].sort(([a], [b]) => a - b)) {
    length += Math.max(0, finish - Math.max(start, end));
    end = Math.max(end, finish);
  }
  return length;
}

function normalize(value, root) {
  const ids = new Map();
  // Identity relationships still have to match. Preserve user/model text,
  // except generated identifiers, the temporary workspace and clock values.
  const generated = /\b(?:[0-9a-f]{64}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\b/gi;
  const clock = /\b20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z\b/g;
  const normalizeText = text => text.replaceAll(root, '<workspace>').replace(clock, '<timestamp>')
    .replace(generated, id => {
      if (!ids.has(id)) ids.set(id, '<id-' + ids.size + '>');
      return ids.get(id);
    });
  const transform = (input, key, parent) => {
    if (typeof input === 'string') {
      if (key === 'blob' || key === 'sha256' && parent?.size !== undefined && parent?.mode !== undefined) return input;
      if (['commitId', 'dev', 'ino'].includes(key)) return '<environment>';
      return normalizeText(input);
    }
    if (typeof input === 'number' && ['time', 'time0', 'timestamp', 'startedMs'].includes(key)) return 0;
    if (Array.isArray(input)) return key === 'dt' ? input.map(() => 0) : input.map(element => transform(element));
    if (!input || typeof input !== 'object') return input;
    return Object.fromEntries(Object.entries(input).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a.localeCompare(b))
      .map(([field, entry]) => [normalizeText(field), transform(entry, field, input)]));
  };
  return transform(value);
}

const percentile = (values, q) => {
  const ordered = [...values].sort((a, b) => a - b);
  if (q === 0.5 && ordered.length % 2 === 0) return (ordered[ordered.length / 2 - 1] + ordered[ordered.length / 2]) / 2;
  return ordered[Math.max(0, Math.ceil(ordered.length * q) - 1)];
};
const summary = values => ({ min: Math.min(...values), median: percentile(values, 0.5), p95: percentile(values, 0.95) });
const baseline = options.compare && JSON.parse(readFileSync(options.compare, 'utf8'));
const data = {};
for (const scenario of selected) {
  const samples = data[scenario] = { cold: [], warm: [] };
  for (let index = 0; index < count; index++) {
    for (const { phase, ...row } of await sample(scenario)) {
      samples[phase].push(row);
      if (baseline) assert.deepStrictEqual(row.behavior, baseline.data[scenario][phase][index].behavior,
        `${scenario}/${phase} sample ${index + 1}`);
    }
  }
  for (const [phase, rows] of Object.entries(samples)) {
    console.log(JSON.stringify({ scenario, phase, count, milliseconds: Object.fromEntries(
      ['firstTextMs', 'lastTextMs', 'turnEndMs', 'settledMs'].map(metric => [metric, summary(rows.map(row => row[metric]))])),
    prepare: summary(rows.map(row => row.phases.prepare)),
    capture: summary(rows.map(row => row.phases.contextCapture)),
    captureCalls: summary(rows.map(row => row.calls.contextCapture)),
    ...Object.fromEntries(['mainJobLookup', 'attribution', 'sessionFlush', 'workspaceSnapshot', 'workspaceScan', 'workspaceGit', 'model', 'modelAndTool']
      .map(key => [key, summary(rows.map(row => row.phases[key] ?? 0))])),
    ...(scenario === 'tool' ? { tool: summary(rows.map(row => row.phases.tool)) } : {}),
    ...(scenario === 'rewrite' ? { review: summary(rows.map(row => row.phases.review)), rewrite: summary(rows.map(row => row.phases.rewrite)) } : {}) }));
  }
}
writeFileSync(options.output, JSON.stringify({ count, data }));
