import { canonicalJson, digest, fail, shape, text, integer, array, oneOf } from './contracts.mjs';
import { TreeService } from './tree.mjs';
import { ExperienceService } from './experience.mjs';
import { ItemService } from './items.mjs';
import { linkedMethodInput } from './checkpoint-learning.mjs';
import { bindTurnSnapshot } from './ui.mjs';
import { HarnessError } from '@deepseek-ai/dsh-llm';

const requiredString = { type: 'string', required: true };
const requiredVersion = { type: 'integer', required: true };
const strings = { type: 'array', required: true, items: { type: 'string' } };
const memoryObject = { type: 'object', additionalProperties: true };
const memoryText = { oneOf: [{ type: 'string' }, memoryObject] };
export const TREE_TOOLS = Object.freeze({
  arcfold_mark_complete: { nodeId: requiredString, expectedRevision: requiredVersion, reason: requiredString },
  arcfold_read_history: { nodeId: requiredString, kind: { type: 'string', enum: ['summary', 'turns'], required: true }, afterTurnId: { type: 'string' }, limit: { type: 'integer' } },
  arcfold_read_item: { itemId: requiredString, expectedVersion: { type: 'integer' } },
  arcfold_read_method: { methodId: requiredString, expectedVersion: { type: 'integer' } },
  arcfold_remember: { kind: { type: 'string', enum: ['fact', 'understanding', 'method'], required: true }, content: { type: 'string' },
    nodeId: { type: 'string' }, serves: { type: 'string' }, extra: memoryObject,
    short: { oneOf: [memoryObject, { type: 'null' }] }, long: { oneOf: [memoryObject, { type: 'null' }] }, sourceIds: strings },
  arcfold_revise: { itemId: requiredString, expectedVersion: requiredVersion, action: { type: 'string', enum: ['rewrite', 'withdraw'], required: true },
    content: memoryText, sourceIds: strings },
  arcfold_run_method_script: { methodId: requiredString, expectedVersion: requiredVersion, scriptId: requiredString, args: { type: 'object', required: true, additionalProperties: true } },
  arcfold_request_script: { methodId: { type: 'string' }, expectedVersion: { type: 'integer' }, purpose: requiredString, evidenceIds: strings, fileRefs: strings },
});
const descriptions = {
  arcfold_mark_complete: '把本轮目标标为助手判断的完成，保留理由和来源；先检查对应钩子，用户仍可重新打开。',
  arcfold_read_history: '在当前节点的上级链或直接子节点分页读取原始经历或摘要。来源已撤回时不返回原文。',
  arcfold_read_item: '按编号读取当前路径上一条有效事实、理解或方法的全文和准确版本。用于背景中截断的条目或只列出名称的长方法。预期版本失效时按当前版本重查。读取不扩大权限。',
  arcfold_read_method: '兼容旧调用的读取工具。读取当前范围内一个有效方法的完整说明、准确版本和脚本逻辑编号。',
  arcfold_remember: '只在用户本轮明确要求记住或以后沿用时，写一条事实、理解或方法。sourceIds 只能用本轮用户发言的编号。省略目标时挂当前唯一目标。方法用 serves 指向有效的事实或理解，extra 说明多出的步骤、格式、工具或时机，提供 short 或 long。',
  arcfold_revise: '只在本轮用户明确要求改写或撤回已记条目时使用。先读取版本。仅修改所指部分，保留仍成立的限制和例外。本轮临时做法不改长期约定。改写事实或理解时 content 为完整新正文，改写方法时 content 为 short 和 long 对象。撤回时不传 content。sourceIds 只能用本轮用户发言的编号。',
  arcfold_run_method_script: '通过受限执行入口运行当前有效方法脚本。自动检查版本、权限和快照；参数不接受路径、命令或权限覆盖。',
  arcfold_request_script: '根据本轮真实证据排入专用脚本作者。新方法省略methodId/expectedVersion，不要求先有方法。evidenceIds只取本轮授权背景evidence中的id。fileRefs只取背景fileRefs中已登记的逻辑编号，不是文件名或路径；背景fileRefs为空时必须传[]。工作区文件名及读写目标写在purpose中，由作者只读工具核实；无需让用户另外上传工作区文件。purpose只描述业务输入、输出与约束，不另设计命令行开关或要求将作者私有脚本写到工作区。宿主固定以--input临时JSON参数文件调用，试跑加--dry-run；正式执行由arcfold_run_method_script的可信权限控制，不需要额外apply/write开关。返回任务状态，不自动执行；不要无限轮询。',
};

export async function nativeTreeCall(ctx, runtime, exec) {
  const agent = exec.agent; exec.signal?.throwIfAborted();
  if (!exec.signal || !agent || ctx.agents.get(agent.id) !== agent || ctx.agents.currentInitiator() !== agent || agent.status !== 'running' || runtime.mainAgents.get(agent.session.id) !== agent || exec.parent !== undefined || exec.rootCallId !== exec.callId || !exec.callId) fail('MAIN_REQUIRED', 'Only the exact direct native main call may use tree tools');
  const events = await runtime.freezeSession(agent.session); exec.signal.throwIfAborted();
  const start = events.findLast(e => e.type === 'turn/start'), step = events.findLast(e => e.type === 'step/start');
  const call = events.find(e => e.type === 'tool/call' && e.data.callId === exec.callId);
  const message = call && events.findLast(e => e.seq < call.seq && e.type === 'assistant/message');
  const block = message?.data.message?.content?.find(b => b.type === 'tool-call' && b.id === exec.callId);
  if (!start || !step || step.seq < start.seq || !call || call.seq < step.seq || call.data.name !== exec.name || block?.name !== exec.name || block.arguments !== call.data.arguments || message.data.message.source?.kind !== 'model' || canonicalJson(JSON.parse(call.data.arguments)) !== canonicalJson(exec.arguments) || events.some(e => e.seq > step.seq && ['step/end', 'turn/end'].includes(e.type)) || events.some(e => e.seq > call.seq && e.type === 'tool/result' && e.data.message.toolCallId === exec.callId)) fail('NATIVE_CALL_REQUIRED', 'Call must match its complete durable assistant and live step');
  const job = runtime.mainJob(agent.session.id, start.data.turn), scope = runtime.builder.capture(agent.session.id);
  if (!job || job.status !== 'submitted' || job.trigger.turnId !== scope.turnId || job.input.assignmentRevision !== scope.assignmentRevision) fail('MAIN_REQUIRED', 'Main call has no current owned logical turn');
  runtime.jobs.assertCurrent(job);
  const invocation = runtime.repo.list('tree_invocations', i => i.jobId === job.id && i.stepStartSeq === step.seq)[0];
  const exposure = invocation && runtime.repo.list('tree_exposures', e => e.invocationId === invocation.id && !e.revoked)[0];
  if (!exposure) fail('EXPOSURE_REQUIRED', 'The native request must have a recorded current exposure');
  return { agent, job, scope, exposure, events, call, actor: { kind: 'model', role: 'main', id: job.id }, requestId: digest(['tree-tool', agent.session.id, exec.callId]) };
}

export async function executeTreeTool(ctx, runtime, name, args, exec) {
  const current = await nativeTreeCall(ctx, runtime, exec), { agent, job, scope, exposure, requestId, actor } = current;
  const repo = runtime.repo, context = () => ({ actor, nodeIds: scope.nodeIds }), options = { repository: repo, resolveSource: runtime.resolveSource, context };
  if (name === 'arcfold_remember' || name === 'arcfold_revise') {
    const remember = name === 'arcfold_remember';
    if (remember) shape(args, ['kind', 'sourceIds'], ['nodeId', 'content', 'serves', 'extra', 'short', 'long']);
    else shape(args, ['itemId', 'expectedVersion', 'action', 'sourceIds'], ['content']);
    const userRefs = repo.get('tree_turns', scope.turnId).userSourceRefs, ids = scope.ancestorPaths.flat();
    const sourceRefs = array(args.sourceIds, 'sourceIds', 20).map(id => {
      const source = job.input.sources.find(source => source.id === id && source.role === 'user' && source.origin === 'user');
      if (!source || !userRefs.some(ref => canonicalJson(ref) === canonicalJson(source.ref)))
        fail('MEMORY_USER_SOURCE', '只可引用这一轮用户本人发言的来源编号。');
      return source.ref;
    });
    const items = new ItemService({ ...options, context: () => ({ actor, nodeIds: ids, currentUserRefs: userRefs }) });
    if (remember) {
      const nodeId = args.nodeId ?? (scope.nodeIds.length === 1 ? scope.nodeIds[0] : null);
      if (!ids.includes(nodeId)) fail('OUT_OF_SCOPE', '请指定当前路径内的目标。');
      if (args.kind === 'method' && (!args.serves || !args.extra || args.content !== undefined)) fail('METHOD_TARGET_REQUIRED', '方法须提供服务条目、补充内容和方法文本。');
      if (args.kind !== 'method' && ['serves', 'extra', 'short', 'long'].some(key => Object.hasOwn(args, key)))
        fail('INVALID_SHAPE', '只有方法接受关联和做法字段。');
      if (args.kind !== 'method') text(args.content, 'content', 2000);
      const content = args.kind === 'method'
        ? linkedMethodInput({ short: args.short, long: args.long ?? null, extra: args.extra }, args.serves, sourceRefs) : args.content;
      return items.remember({ requestId, expected: {}, input: { nodeId, kind: args.kind, content, sourceRefs } }).result;
    }
    integer(args.expectedVersion, 'expectedVersion');
    const item = repo.get('tree_items', args.itemId);
    if (!item || !ids.includes(item.nodeId)) fail('OUT_OF_SCOPE', '条目须在当前路径内。');
    if ((args.action === 'rewrite') !== Object.hasOwn(args, 'content')) fail('INVALID_SHAPE', '改写须提供新正文，撤回无需正文。');
    return items.reviseFromUserTurn({ requestId, expected: { ['tree_items:' + item.id]: item.revision },
      input: { itemId: item.id, version: args.expectedVersion, action: args.action, sourceRefs,
        ...(args.action === 'rewrite' ? { replacement: args.content } : {}) } }).result;
  }
  if (name === 'arcfold_mark_complete') {
    shape(args, ['nodeId', 'expectedRevision', 'reason']); integer(args.expectedRevision, 'expectedRevision', 1); text(args.reason, 'reason', 2000);
    if (!scope.nodeIds.includes(args.nodeId)) fail('OUT_OF_SCOPE', 'Only a directly assigned node may be marked complete');
    const result = runtime.hooks(agent.session.id).evaluate({ sessionId: agent.session.id, moment: 'node_complete', eventKey: exec.callId, fields: { completedBy: 'model' }, signal: exec.signal });
    if (result.decision !== 'allow') fail('HOOK_DENIED', 'Completion is blocked by a current method check');
    const before = repo.list('tree_nodes'), receipt = new TreeService(options).setStatus({ requestId, expected: { ['tree_nodes:' + args.nodeId]: args.expectedRevision }, input: { nodeId: args.nodeId, status: 'completed', sourceRefs: job.input.sources.map(s => s.ref) } });
    runtime.metrics.observeTree(receipt, before, { logicalTurnId: scope.turnId });
    repo.command('recordCompletionReason', { requestId: digest([requestId, 'reason']), expected: {}, input: { nodeId: args.nodeId, reason: args.reason, callId: exec.callId, receiptId: receipt.id } }, actor, () => ({ receiptId: receipt.id }));
    // Final consolidation is queued after the current turn has settled.
    return { ...receipt.result, revision: repo.get('tree_nodes', args.nodeId).revision, receiptId: receipt.id };
  }
  if (name === 'arcfold_read_history') {
    shape(args, ['nodeId', 'kind'], ['afterTurnId', 'limit']); oneOf(args.kind, ['summary', 'turns'], 'kind');
    const history = new ExperienceService({ ...options, sources: runtime.sources }); history.assertReadScope(args.nodeId);
    if (args.kind === 'turns') return history.history(args.nodeId, { afterTurnId: args.afterTurnId ?? null, limit: args.limit ?? 10 });
    const summary = runtime.builder.summary(repo.get('tree_nodes', args.nodeId)); return { items: summary ? [summary] : [], revokedRefs: [], nextCursor: null };
  }
  if (name === 'arcfold_read_item' || name === 'arcfold_read_method') {
    const legacy = name === 'arcfold_read_method', idKey = legacy ? 'methodId' : 'itemId';
    shape(args, [idKey], ['expectedVersion']);
    if (!legacy && args.expectedVersion !== undefined) integer(args.expectedVersion, 'expectedVersion', 1);
    const itemId = args[idKey], row = runtime.builder.readableItem(scope.ancestorPaths.flat(), itemId);
    if (!row || (legacy && !row.method) || (args.expectedVersion !== undefined && args.expectedVersion !== row.item.activeVersion)) {
      if (legacy) fail('METHOD_STALE', 'Method is unavailable in the current scope/version');
      fail('ITEM_STALE', '条目在当前路径或版本不可用。请核对本轮背景中的条目和当前版本。');
    }
    const version = row.item.activeVersion, value = { itemId, version };
    repo.command(legacy ? 'recordFullMethodRead' : 'recordFullItemRead',
      { requestId, expected: { ['tree_items:' + itemId]: row.item.revision }, input: { ...value, exposureId: exposure.id } }, actor, () => {
      const old = repo.get('tree_exposures', exposure.id), values = old.itemReadVersions ?? [];
      if (!values.some(v => v.itemId === itemId && v.version === version))
        repo.save('tree_exposures', { ...old, itemReadVersions: [...values, value] }, old.revision);
      return value;
    });
    const scopeNodeId = row.item.nodeId, sourceKind = row.version.sourceKind;
    if (!row.method) return { ...value, kind: row.item.kind, scopeNodeId, sourceKind, content: row.version.content,
      ...(row.version.subject ? { subject: row.version.subject } : {}), ...(row.version.basis ? { basis: row.version.basis } : {}) };
    const { short, long, servesItemId, extra } = row.method;
    const scripts = row.method.scripts.map(s => {
      const artifact = repo.list('tree_script_artifacts', a => a.scriptId === s.id && a.version === s.version && a.methodId === itemId)[0];
      return { scriptId: s.id, usage: artifact?.usage ?? '' };
    });
    if (legacy) return { methodId: itemId, version, long, scopeNodeId, scripts };
    return { ...value, kind: 'method', scopeNodeId, sourceKind, content: { short, long, ...(servesItemId ? { servesItemId, extra } : {}) }, scripts };
  }
  if (name === 'arcfold_request_script') {
    shape(args, ['purpose', 'evidenceIds', 'fileRefs'], ['methodId', 'expectedVersion']); text(args.purpose, 'purpose', 2000); array(args.evidenceIds, 'evidenceIds', 20); array(args.fileRefs, 'fileRefs', 20);
    if (scope.nodeIds.length !== 1 && !args.methodId) fail('SCRIPT_SCOPE_AMBIGUOUS', 'A multi-goal script request must identify its existing method');
    const nodeId = args.methodId ? repo.get('tree_items', args.methodId)?.nodeId : scope.nodeIds[0];
    const result = runtime.writers.request(args, { job, callId: exec.callId, nodeId, exposureId: exposure.id }); runtime.kick(); return result;
  }
  if (name === 'arcfold_run_method_script') {
    shape(args, ['methodId', 'expectedVersion', 'scriptId', 'args']); integer(args.expectedVersion, 'expectedVersion', 1);
    const resources = runtime.resourcesFor(runtime.host.workingDirectory.get(agent.session));
    const broker = resources.brokerFor({ ...current, exec }); const result = await broker.run(args, { signal: exec.signal });
    if (result.snapshotId) bindTurnSnapshot(repo, result.snapshotId, scope.turnId);
    return { runId: result.id, exitCode: result.result?.code ?? null, stdout: result.result?.stdout ?? '', stderr: result.result?.stderr ?? '', truncated: result.result?.truncated ?? false, snapshotId: result.snapshotId ?? null, ...(result.error ? { denial: result.error.code } : {}) };
  }
  fail('TOOL_NOT_FOUND', 'Unknown tree tool');
}

export function mountTreeTools(ctx, runtime) {
  for (const [name, parameters] of Object.entries(TREE_TOOLS)) ctx.tools.register(runtime.defineTool({ name, description: descriptions[name], parameters,
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      try { return { ok: true, value: await executeTreeTool(ctx, runtime, name, args, exec) }; }
      catch (error) { if (error instanceof HarnessError) throw error; throw new HarnessError(error.message, error.code ?? 'TREE_TOOL_FAILED', { cause: error }); }
    },
    presentCall: () => ({ card: 'generic', title: descriptions[name],
      kind: ['arcfold_run_method_script', 'arcfold_remember', 'arcfold_revise'].includes(name) ? 'write' : 'read' }),
  }));
}
