import { canonicalJson, digest, fail, jsonClone } from './contracts.mjs';
import { workView } from './cognition.mjs';
import { DomainService } from './tree.mjs';
import { TREE_CONTEXT_SOURCE, assertOwnedCompaction } from './host-context.mjs';

const actor = { kind: 'program', id: 'tree-context' };
import { liveBasis } from './modeling.mjs';
const versionId = (id, version) => digest(['item_version', id, version]);
const retired = 'arcfold/tree-context-retired';
// Earlier layers can still carry uncapped items or summary decisions. Refresh
// them once on resume, using the same full/delta projection.
const layerFormat = 'lines-v3';
const layerInstruction = '同一编号以最后一行为准；标为撤回的不再适用。';
const itemBodyLimit = 600;
const statusNames = { active: '进行中', paused: '已暂停', completed: '已完成', abandoned: '已放弃' };
const statusOrigins = { user: '用户设定', model: '助手判断', cascade: '随上级变化' };
const sourceNames = { user_expressed: '用户表达', assistant_inferred: '助手推断', unknown: '来源未明' };
const validationNames = { unverified: '未核验', supported: '已有支持', refuted: '已有反证' };
const singleLine = text => text.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ↵ ');
const labelled = (label, value) => value ? label + ' ' + value : '';
const changesHeading = id => id + ' 目标背景更新';
export const backgroundTextBytes = texts => texts.reduce((size, text) => size + Buffer.byteLength(text), 0);

function selectItem({ item, version, method }, own) {
  const type = { fact: '事实', understanding: '理解', method: '方法' }[item.kind];
  const ownLong = Boolean(own && method?.long);
  let parts;
  if (method) {
    const { long, short, servesItemId } = method;
    parts = [long?.name, labelled('服务条目', servesItemId), long?.description];
    if (ownLong) parts.push(labelled('何时用', long.whenToUse), labelled('步骤', long.steps),
      labelled('注意事项', long.pitfalls), labelled('验证', long.verify));
    if (!long || ownLong) parts.push(labelled('何时用', short?.situation), labelled('怎样做', short?.action),
      labelled('依据', short?.basis), labelled('何时不用', short?.notApplicable));
  } else {
    parts = [version.content, labelled('依据', version.basis)];
  }
  const origin = ['版本 ' + item.activeVersion, sourceNames[version.sourceKind] ?? '来源未明', validationNames[item.validation],
    labelled('对象', version.subject)].filter(Boolean).join('；');
  const body = singleLine([origin, ...parts].filter(Boolean).join('；')), chars = [...body], truncated = chars.length > itemBodyLimit;
  // A prefix may end just before an exception. Offer a handle, never a partial instruction.
  const text = truncated ? singleLine('版本 ' + item.activeVersion + '；' + (sourceNames[version.sourceKind] ?? '来源未明') +
    '；已截断，使用 arcfold_read_item 读取条目 ' + item.id + ' 全文后再判断') : body;
  const methodDetail = !truncated && (ownLong ? 'long' : method?.short && !method.long ? 'short' : null);
  return { id: item.id, type, text, itemVersion: item.activeVersion, bodyChars: Math.min(chars.length, itemBodyLimit),
    fullText: !truncated && (!method || Boolean(methodDetail)),
    ...(ownLong ? { ownOnly: true } : {}), ...(methodDetail ? { methodDetail } : {}) };
}

// Render the selected snapshot. The row id, item version and evidence anchors
// stay stable when the same facts are sent across several native requests.
export function renderLayer(value) {
  const rows = [], { id, name, status, statusOrigin } = value.target;
  const add = (rowId, type, parts, evidence = {}) => {
    rows.push({ id: rowId, text: rowId + ' ' + type + ' · ' + singleLine(parts.filter(Boolean).join('；')), ...evidence });
  };
  add(id, '目标', [name, statusNames[status], statusOrigins[statusOrigin]]);
  for (const { id, type, text, bodyChars: _bodyChars, fullText: _fullText, ...evidence } of value.items) add(id, type, [text], evidence);
  if (value.experience) {
    const { version, oneLine, body } = value.experience, summaryVersion = { nodeId: id, version };
    if (oneLine) add(id + '/概况', '经历概况', [oneLine], { summaryVersion });
    if (body) {
      for (const [label, content] of [['做到哪', body.status], ['已有产出', body.outputs?.join('；')],
        ['下一步', body.next], ['待定', body.pending?.join('；')]]) {
        if (content) add(id + '/' + label, label, [content], { summaryVersion, ownOnly: true });
      }
    }
  }
  for (const child of value.children) add(id + '/子目标/' + child.id, '子目标', [child.name, statusNames[child.status],
    statusOrigins[child.statusOrigin], child.possiblySetDown ? '可能已放下' : '', child.oneLine], { ownOnly: true, childId: child.id });
  for (const probe of value.probes) add(probe.itemId + '/待核对', '待核对', [probe.what],
    { ownOnly: true, probe: { itemId: probe.itemId, version: probe.version, textHash: digest(probe.what) } });
  return rows;
}

function layerText(rows, heading = null) {
  return [...(heading ? [heading] : []), ...rows.map(row => row.text), layerInstruction].join('\n');
}
const sameRow = (row, old) => old && row.text === old.text && row.itemVersion === old.itemVersion;

// The text is stored once, in the actual message. The matching row identities
// and version numbers let the host interpret deltas without parsing prose.
function readLayer(nodeId, messages) {
  if (!messages.length) return null;
  const rows = new Map();
  let changeBytes = 0;
  for (const [index, { source, content }] of messages.entries()) {
    const mode = index === 0 ? 'full' : 'changes';
    const text = content[0]?.text, layer = source.layer;
    if (layer?.format !== layerFormat || layer.mode !== mode || !Array.isArray(layer.rows) || !Array.isArray(source.itemVersions) ||
        content.length !== 1 || content[0].type !== 'text' || typeof text !== 'string') return null;
    const lines = text.split('\n');
    if (lines.pop() !== layerInstruction || (index > 0 && lines.shift() !== changesHeading(nodeId)) || lines.length !== layer.rows.length) return null;
    const itemVersions = new Map(source.itemVersions.map(v => [v.itemId, v.version]));
    if (itemVersions.size !== source.itemVersions.length) return null;
    for (const [index, row] of layer.rows.entries()) {
      if (!row || typeof row.id !== 'string' || !lines[index].startsWith(row.id + ' ')) return null;
      const itemVersion = itemVersions.get(row.id);
      if (row.removed) {
        if (mode !== 'changes' || itemVersion !== undefined || lines[index] !== row.id + ' 撤回') return null;
        rows.delete(row.id);
      } else rows.set(row.id, { ...row, itemVersion, text: lines[index] });
      itemVersions.delete(row.id);
    }
    if (itemVersions.size) return null;
    if (index > 0) changeBytes += Buffer.byteLength(text);
  }
  return { rows, changeBytes };
}

const componentGroups = messages => {
  const byKey = new Map();
  for (const message of messages) {
    const key = message.source.componentKey;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(message);
  }
  return byKey;
};
const componentSource = segment => ({ kind: TREE_CONTEXT_SOURCE, componentKey: segment.key, componentVersion: segment.version });
const textMessage = (source, text) => ({ source, content: [{ type: 'text', text }] });
function writeLayer(segment, rows, mode) {
  const itemVersions = rows.filter(row => row.itemVersion !== undefined).map(row => ({ itemId: row.id, version: row.itemVersion }));
  const source = { ...componentSource(segment), itemVersions,
    layer: { format: layerFormat, mode, rows: rows.map(({ text, itemVersion, ...row }) => row) } };
  return textMessage(source, layerText(rows, mode === 'changes' ? changesHeading(segment.nodeId) : null));
}

function mapNodeRevisions(nodes, update) {
  return nodes.map(({ path, ...node }) => ({ ...update(node), path: path.map(update) }));
}

function authorityChanges(before, current) {
  const changes = { turnAuthorityUpdate: 'fields' };
  for (const key of ['logicalTurnId', 'assignmentRevision', 'backgroundOrder', 'evidence', 'fileRefs']) {
    if (canonicalJson(before[key]) !== canonicalJson(current[key])) changes[key] = current[key];
  }
  const withoutRevision = ({ expectedRevision, ...node }) => node;
  if (canonicalJson(mapNodeRevisions(before.nodes, withoutRevision)) !== canonicalJson(mapNodeRevisions(current.nodes, withoutRevision))) {
    changes.nodes = current.nodes;
  } else {
    const beforeRevisions = new Map(before.nodes.flatMap(node => [node, ...node.path]).map(node => [node.id, node.expectedRevision]));
    const ordered = [...current.nodes, ...current.nodes.flatMap(node => node.path)];
    const revisions = new Map(ordered.filter(node => beforeRevisions.get(node.id) !== node.expectedRevision)
      .map(({ id, expectedRevision }) => [id, { id, expectedRevision }]));
    if (revisions.size) {
      changes.turnAuthorityUpdate = 'revisions';
      changes.nodes = [...revisions.values()];
    }
  }
  return changes;
}

function readTurnAuthority(messages, reusable) {
  if (!messages.length) return null;
  let table, changeBytes = 0;
  try {
    for (const [index, { source, content }] of messages.entries()) {
      if (source.authorityMode !== (index ? 'changes' : 'full') || !reusable(source) ||
          content.length !== 1 || content[0].type !== 'text') return null;
      const text = content[0].text, value = JSON.parse(text);
      if (!index) table = value;
      else {
        const { turnAuthorityUpdate, nodes, ...changes } = value;
        table = { ...table, ...changes };
        if (turnAuthorityUpdate === 'revisions') {
          const revisions = new Map(nodes.map(node => [node.id, node.expectedRevision]));
          table.nodes = mapNodeRevisions(table.nodes, node => revisions.has(node.id) ? { ...node, expectedRevision: revisions.get(node.id) } : node);
        } else if (turnAuthorityUpdate === 'fields') {
          if (nodes) table.nodes = nodes;
        } else return null;
        changeBytes += Buffer.byteLength(text);
      }
      if (digest(table) !== source.componentVersion) return null;
    }
    return { table, changeBytes };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) return null;
    throw error;
  }
}

/** Plan against the actual session surface, including partial or old layers. */
export function planTreeContext(snapshot, messages, reusable) {
  const groups = componentGroups(messages), kept = new Set(), additions = [];
  for (const segment of snapshot.segments) {
    const previous = groups.get(segment.key) ?? [];
    if (segment.layerRows) {
      const eligible = previous.every(m => reusable(m.source) && (segment.own || !m.source.layer?.rows?.some(row => row.ownOnly)));
      const previousLayer = eligible && readLayer(segment.nodeId, previous);
      // Never leave a replaced, removed or newly restricted item in an earlier message.
      const current = new Map(segment.layerRows.map(row => [row.id, row]));
      if (previousLayer && [...previousLayer.rows.values()].every(row =>
        row.itemVersion === undefined || (current.has(row.id) && sameRow(row, current.get(row.id))))) {
        const currentIds = new Set(segment.layerRows.map(row => row.id));
        const changes = segment.layerRows.filter(row => !sameRow(row, previousLayer.rows.get(row.id)));
        for (const id of previousLayer.rows.keys()) if (!currentIds.has(id)) changes.push({ id, text: id + ' 撤回', removed: true });
        if (!changes.length) { previous.forEach(m => kept.add(m)); continue; }
        const delta = writeLayer(segment, changes, 'changes');
        if (previousLayer.changeBytes + Buffer.byteLength(delta.content[0].text) <= Buffer.byteLength(segment.text)) {
          previous.forEach(m => kept.add(m));
          additions.push(delta);
          continue;
        }
      }
      additions.push(writeLayer(segment, segment.layerRows, 'full'));
      continue;
    }
    if (segment.key.startsWith('turn-authority:')) {
      const last = readTurnAuthority(previous, reusable), source = { ...componentSource(segment), sourceRefs: segment.sourceRefs };
      if (last && previous.at(-1).source.componentVersion === segment.version) {
        previous.forEach(message => kept.add(message));
        continue;
      }
      if (last) {
        const text = canonicalJson(authorityChanges(last.table, JSON.parse(segment.text)));
        if (last.changeBytes + Buffer.byteLength(text) <= Buffer.byteLength(segment.text)) {
          previous.forEach(message => kept.add(message));
          additions.push(textMessage({ ...source, authorityMode: 'changes' }, text));
          continue;
        }
      }
      additions.push(textMessage({ ...source, authorityMode: 'full' }, segment.text));
      continue;
    }
    const eligible = previous.filter(m => (!segment.key.startsWith('cross-session:') || m.source.componentVersion === segment.version) && reusable(m.source));
    eligible.forEach(m => kept.add(m));
    const last = eligible.at(-1)?.source;
    if (last?.componentVersion === segment.version) continue;
    let text = segment.text, overview;
    if (segment.key === 'global-overview') {
      overview = JSON.parse(segment.text).globalOverview;
      if (last?.overview) {
        const old = new Map(last.overview.map(row => [row.id, row])), now = new Set(overview.map(row => row.id));
        const changes = [...overview.filter(row => !old.has(row.id) || canonicalJson(row) !== canonicalJson(old.get(row.id))), ...[...old.values()].filter(row => !now.has(row.id)).map(row => ({ id: row.id, removed: true }))];
        text = canonicalJson({ globalOverviewChanges: changes, instruction: '只更新这些节点；同一编号以最后一行为准，removed 表示不再列入进行中概貌。' });
      }
    }
    additions.push(textMessage({ ...componentSource(segment), sourceRefs: segment.sourceRefs, itemVersions: segment.itemVersions, summaryVersions: segment.summaryVersions,
      ...(segment.turnAssignments ? { turnAssignments: segment.turnAssignments } : {}), ...(overview ? { overview } : {}) }, text));
  }
  return { retained: messages.filter(m => kept.has(m)), retire: messages.filter(m => !kept.has(m)), additions };
}

export function visibleTreeItems(snapshot, messages) {
  const groups = componentGroups(messages), visible = new Map();
  for (const segment of snapshot.segments) {
    if (!segment.layerRows) continue;
    const actual = readLayer(segment.nodeId, groups.get(segment.key) ?? []);
    if (!actual || actual.rows.size !== segment.layerRows.length || segment.layerRows.some(row => !sameRow(row, actual.rows.get(row.id))))
      fail('CONTEXT_STALE', 'Full background and changes must reconstruct the current target rows');
    for (const row of actual.rows.values()) if (row.itemVersion !== undefined) visible.set(row.id, row.itemVersion);
  }
  if (visible.size !== snapshot.itemVersions.length || snapshot.itemVersions.some(v => visible.get(v.itemId) !== v.version))
    fail('CONTEXT_STALE', 'Visible item versions differ from the current selection');
  return snapshot.itemVersions.map(v => ({ itemId: v.itemId, version: visible.get(v.itemId) }));
}

export class ContextBuilder extends DomainService {
  constructor(options) { super(options); this.sources = options.sources; this.mounted = new Map(); }
  activeItems(nodeIds, { includeFacts = false } = {}, available = this.resolveSource) {
    const kinds = includeFacts ? ['fact', 'understanding', 'method'] : ['understanding', 'method'];
    return this.repo.listByNodeIds('tree_items', nodeIds, item => kinds.includes(item.kind))
      .map(item => this.#activeRow(item, available)).filter(Boolean)
      .sort((a, b) => nodeIds.indexOf(a.item.nodeId) - nodeIds.indexOf(b.item.nodeId) || a.item.id.localeCompare(b.item.id));
  }
  workItems(nodeIds, resolveSource = this.resolveSource) {
    const result = [];
    for (const view of workView(this.repo, { nodeIds, resolveSource })) {
      if (!nodeIds.includes(view.nodeId)) continue;
      const item = this.repo.get('tree_items', view.id);
      if (!item || item.activeVersion !== view.version || item.nodeId !== view.nodeId) continue;
      const row = this.#activeRow(item, resolveSource);
      if (!row) continue;
      const { content, sourceKind, sourceRefs, subject } = view;
      result.push({ item, method: row.method, version: { ...row.version, content, sourceKind, sourceRefs, subject } });
    }
    return result;
  }
  readableItem(nodeIds, itemId) {
    return this.workItems(nodeIds).find(row => row.item.id === itemId) ?? null;
  }
  #activeRow(item, available = this.resolveSource) {
    if (item.lifecycle !== 'active' || item.stale || !item.activeVersion) return null;
    const version = this.repo.get('tree_item_versions', versionId(item.id, item.activeVersion));
    if (!version || version.sourceRefs.some(ref => !available(ref)) || !liveBasis(this.repo, version.model) || !liveBasis(this.repo,version.cognitionBasis)) return null;
    if (item.kind === 'method') {
      const method = this.repo.get('tree_methods', digest(['method', item.id, item.activeVersion]));
      return method && !method.pendingScriptRequests.length ? { item, version, method } : null;
    }
    // A developed understanding shows the one version it grew from, so the
    // reader can tell what was judged before and what this step added.
    const before = version.reason === 'developed' ? this.repo.get('tree_item_versions', versionId(item.id, version.supersedes)) : null;
    return { item, version, ...(before ? { previous: { content: before.content, basis: version.basis } } : {}) };
  }
  // What a list of goals shows about one goal. A summary written before main
  // renamed the goal is hidden until it is refreshed; a "may have been put
  // down" mark is shown only while no turn has come back to the goal since.
  glance(node, summary = this.summary(node)) {
    if (!summary) return { oneLine: '' };
    return { oneLine: node.summaryNameStale ? '' : summary.oneLine,
      ...(summary.setDown && !node.summaryNameStale && summary.throughTurnIds.includes(node.lastOwnTurnId) ? { possiblySetDown: true } : {}) };
  }
  summary(node, available = this.resolveSource) {
    const summary = node.currentSummaryId && this.repo.get('tree_summaries', node.currentSummaryId);
    if (!summary || summary.sourceRefs.some(ref => !available(ref)) || summary.throughTurnIds.some(id => {
      const turn = this.repo.get('tree_turns', id); return !turn?.nodeIds.includes(node.id) || turn.assignmentRevision !== summary.assignmentVersions[id];
    })) return null;
    return summary;
  }
  reusableComponent(source) {
    if (source.layer) return this.#reusableLayer(source);
    if (!Array.isArray(source.sourceRefs)) return false;
    let available;
    try {
      available = source.componentKey?.startsWith('cross-session:') && this.sources?.resolveMany
        ? this.sources.resolveMany(source.sourceRefs).every(Boolean) : source.sourceRefs.every(ref => this.resolveSource(ref));
    } catch { return false; }
    return available &&
      (source.itemVersions ?? []).every(v => { const item = this.repo.get('tree_items', v.itemId); return item && !item.stale && !['invalid', 'subsumed'].includes(item.lifecycle); }) &&
      (source.turnAssignments ?? []).every(v => { const turn = this.repo.get('tree_turns', v.turnId); return turn?.status === 'settled' && turn.assignmentRevision === v.assignmentRevision && turn.nodeIds.includes(v.nodeId); }) &&
      (source.summaryVersions ?? []).every(v => Boolean(this.summary({ id: v.nodeId, currentSummaryId: digest(['summary', v.nodeId, v.version]) })));
  }
  #reusableLayer({ componentKey, layer, itemVersions }) {
    if (layer.format !== layerFormat || !Array.isArray(layer.rows) || !Array.isArray(itemVersions) || !componentKey?.startsWith('node:')) return false;
    const nodeId = componentKey.slice('node:'.length), checkedSummaries = new Set();
    try {
      for (const { itemId, version } of itemVersions) {
        const item = this.repo.get('tree_items', itemId), row = this.repo.get('tree_item_versions', versionId(itemId, version));
        if (item?.nodeId !== nodeId || item.activeVersion !== version || item.stale || item.lifecycle !== 'active' ||
            !row || !row.sourceRefs.every(this.resolveSource)) return false;
      }
      for (const row of layer.rows) {
        if (row.removed) continue;
        if (row.childId) {
          const child = this.repo.get('tree_nodes', row.childId);
          if (child?.parentId !== nodeId || child.deleted) return false;
        }
        if (row.summaryVersion) {
          const { nodeId, version } = row.summaryVersion, key = digest(['summary', nodeId, version]);
          if (!checkedSummaries.has(key) && !this.summary({ id: nodeId, currentSummaryId: key })) return false;
          checkedSummaries.add(key);
        }
        if (row.probe) {
          const item = this.repo.get('tree_items', row.probe.itemId);
          if (item?.nodeId !== nodeId || item.lifecycle !== 'active' || !item.probe || item.activeVersion !== row.probe.version ||
              digest(item.probe.what) !== row.probe.textHash || item.probe.evidenceRefs?.some(ref => !this.resolveSource(ref))) return false;
        }
      }
      return true;
    } catch { return false; }
  }
  crossSessionSegments(nodeIds, sessionId, currentTurn) {
    const selected = new Set(nodeIds);
    const turns = this.repo.list('tree_turns', turn => turn.status === 'settled' && turn.settledAt < currentTurn.startedAt && turn.sessionId !== sessionId && turn.nodeIds.some(id => selected.has(id)))
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.sessionId.localeCompare(b.sessionId) || a.nativeTurn - b.nativeTurn || a.id.localeCompare(b.id));
    const recent = turns.slice(-6), entries = [], assignments = [], refs = [];
    let resolved = null;
    if (this.sources?.resolveMany) {
      try {
        const allRefs = recent.flatMap(turn => turn.experienceRefs ?? turn.sourceRefs);
        const allSources = this.sources.resolveMany(allRefs);
        resolved = new Map(allRefs.map((ref, index) => [digest(ref), allSources[index]]));
      } catch { /* Individual turns below retain the conservative fallback. */ }
    }
    let usedBytes = 0, omitted = turns.length - recent.length;
    for (const turn of recent.toReversed()) {
      // A mixed-goal turn can contain private information from another branch.
      // Do not send its unsplit original into a narrower current scope.
      if (turn.nodeIds.some(id => !selected.has(id))) { omitted++; continue; }
      let sources;
      try { sources = resolved ? (turn.experienceRefs ?? turn.sourceRefs).map(ref => resolved.get(digest(ref))) : this.sources?.resolveMany ? this.sources.resolveMany(turn.experienceRefs ?? turn.sourceRefs) : (turn.experienceRefs ?? turn.sourceRefs).map(ref => this.resolveSource(ref)); }
      catch { omitted++; continue; }
      if (sources.some(source => !source)) { omitted++; continue; }
      const visible = sources.filter(source => source.role === 'user' && source.origin === 'user' || source.role === 'assistant' && source.origin === 'model');
      const messages = visible.map(source => ({ role: source.role, text: source.text, sourceId: source.id }));
      const entry = { turnId: turn.id, sessionId: turn.sessionId, messages };
      const bytes = Buffer.byteLength(canonicalJson(entry));
      if (usedBytes + bytes > 48 * 1024) { omitted++; continue; }
      usedBytes += bytes; entries.unshift(entry); refs.push(...visible.map(source => source.ref));
      assignments.push({ turnId: turn.id, nodeId: turn.nodeIds.find(id => selected.has(id)), assignmentRevision: turn.assignmentRevision });
    }
    if (!turns.length) return [];
    const value = { recentOtherSessions: entries, omittedTurns: omitted,
      instruction: '这些是同一目标在其他聊天的原话和答复，不代表用户已采纳助手建议。若未覆盖所需经历，用历史工具查证。' };
    return [{ key: 'cross-session:' + digest([...selected].sort()), nodeId: null, version: digest([value, assignments]),
      text: canonicalJson(value), sourceRefs: refs, itemVersions: [], summaryVersions: [], turnAssignments: assignments }];
  }
  itemBodyCounts(path) {
    const own = path.at(-1);
    const sizes = new Map(path.toReversed().map(nodeId => [nodeId, 0]));
    for (const row of this.workItems(path)) {
      const nodeId = row.item.nodeId;
      sizes.set(nodeId, sizes.get(nodeId) + selectItem(row, nodeId === own).bodyChars);
    }
    return [...sizes].map(([nodeId, chars]) => ({ nodeId, chars }));
  }
  build(nodeIds, role = 'main') {
    const main = role === 'main', paths = nodeIds.map(id => this.repo.ancestors(id)), layers = new Map();
    for (const path of paths) for (const [depth, node] of path.entries()) layers.set(node.id, { node, depth });
    const ordered = [...layers.values()], goalOrder = new Map(nodeIds.map((id, i) => [id, i]));
    if (main) ordered.sort((a, b) => (goalOrder.get(a.node.id) ?? nodeIds.length) - (goalOrder.get(b.node.id) ?? nodeIds.length) || b.depth - a.depth);
    // One synchronous build only. Recheck revocations and assignments on every
    // subsequent build, including the final check before dispatch.
    const availability = new Map(), checked = new Map();
    const available = ref => {
      const key = JSON.stringify(ref);
      if (!availability.has(key)) availability.set(key, this.resolveSource(ref));
      return availability.get(key);
    };
    const summaryFor = node => {
      if (!node.currentSummaryId) return null;
      const key = JSON.stringify([node.id, node.currentSummaryId]);
      if (!checked.has(key)) checked.set(key, this.summary(node, available));
      return checked.get(key);
    };
    const pathIds = ordered.map(({ node }) => node.id);
    const items = main ? this.workItems(pathIds, available) : this.activeItems(pathIds, {}, available);
    const summaries = ordered.map(({ node }) => summaryFor(node)).filter(Boolean), summaryVersions = summaries.map(s => ({ nodeId: s.nodeId, version: s.version }));
    const segments = ordered.map(({ node }) => {
      const rows = items.filter(i => i.item.nodeId === node.id), summary = summaries.find(s => s.nodeId === node.id), own = nodeIds.includes(node.id);
      if (main) rows.sort((a, b) => b.version.createdAt.localeCompare(a.version.createdAt) || a.item.id.localeCompare(b.item.id));
      const value = { target: { id: node.id, name: node.name, status: node.status, statusOrigin: node.statusOrigin },
        ...(main ? { items: rows.map(row => selectItem(row, own)) } : {
          understandings: rows.filter(r => r.item.kind === 'understanding').map(({ item, version, previous }) => ({ id: item.id, version: item.activeVersion, source: version.sourceKind, validation: item.validation, content: version.content, ...(previous ? { previous } : {}) })),
          rules: rows.filter(r => r.method?.short).map(({ item, method }) => ({ id: item.id, version: item.activeVersion, text: method.short })),
          methods: rows.filter(r => r.method?.long).map(({ item, method }) => ({ id: item.id, version: item.activeVersion, name: method.long.name, description: method.long.description })),
        }),
        experience: summary ? { version: summary.version, oneLine: summary.oneLine, ...(own ? { body: summary.body } : {}) } : null,
        children: own ? this.repo.list('tree_nodes', n => !n.deleted && n.parentId === node.id).map(n => ({ id: n.id, name: n.name, status: n.status, ...this.glance(n, summaryFor(n)) })).sort((a, b) => a.id.localeCompare(b.id)) : [],
        probes: !main && own ? this.repo.list('tree_items', i => i.nodeId === node.id && i.lifecycle === 'active' && i.probe)
          .filter(i => !main || !i.probe.evidenceRefs?.some(ref => !available(ref)))
          .map(i => ({ itemId: i.id, version: i.activeVersion, what: i.probe.what })) : [] };
      const layerRows = main ? renderLayer(value).map(row => {
        const child = row.childId && this.repo.get('tree_nodes', row.childId);
        const childSummary = child && !child.summaryNameStale && summaryFor(child);
        return childSummary?.oneLine ? { ...row, summaryVersion: { nodeId: child.id, version: childSummary.version } } : row;
      }) : null;
      const text = layerRows ? layerText(layerRows) : canonicalJson({ ...value, instruction: '同一节点以最后一份背景为准；旧版中没有继续列出的内容已撤销。' });
      return { key: `node:${node.id}`, nodeId: node.id, version: digest(layerRows ?? value), text,
        ...(layerRows ? { layerRows, own, truncatedItemVersions: value.items.filter(row => !row.fullText)
          .map(row => ({ itemId: row.id, version: row.itemVersion })) } : {}),
        sourceRefs: [...rows.flatMap(r => r.version.sourceRefs), ...(summary?.sourceRefs ?? [])],
        itemVersions: rows.map(r => ({ itemId: r.item.id, version: r.item.activeVersion })), summaryVersions: summary ? [{ nodeId: node.id, version: summary.version }] : [] };
    });
    const itemVersions = segments.flatMap(s => s.itemVersions);
    // Names/parent/status/oneLine are the explicitly permitted global discovery
    // view; the parent lets main see where each goal sits in the tree.
    // No sibling understanding, method, source text or summary body enters it.
    const activeNodes = this.repo.list('tree_nodes', n => !n.deleted && n.status === 'active');
    const overview = activeNodes.map(n => ({ id: n.id, parentId: n.parentId ?? null, name: n.name, status: n.status, ...this.glance(n, summaryFor(n)) })).sort((a, b) => a.id.localeCompare(b.id));
    const text = canonicalJson({ globalOverview: overview });
    segments.unshift({ key: 'global-overview', nodeId: null, version: digest(overview), text,
      sourceRefs: activeNodes.flatMap(n => summaryFor(n)?.sourceRefs ?? []), itemVersions: [],
      summaryVersions: activeNodes.flatMap(n => { const summary = summaryFor(n); return summary ? [{ nodeId: n.id, version: summary.version }] : []; }) });
    return { role, nodeIds: [...nodeIds], ancestorPaths: paths.map(p => p.map(n => n.id)), segments, itemVersions, summaryVersions,
      treeRevision: this.repo.meta().treeRevision, renderedHash: digest(segments),
      bytes: main ? backgroundTextBytes(segments.map(s => s.text)) : Buffer.byteLength(segments.map(s => s.text).join('\n')) };
  }
  scope(sessionId) { return this.repo.meta().contextSessions?.[sessionId] ?? null; }
  async activate(sessionId, turnId, { cancelPrevious, expectedEpoch } = {}) {
    const turn = this.repo.get('tree_turns', turnId);
    if (!turn || turn.sessionId !== sessionId) fail('TURN_SCOPE', 'Only this native turn may choose its session scope');
    const token = digest(['scope-transition', sessionId, turnId, turn.assignmentRevision]), previous = this.scope(sessionId);
    if (previous?.token === token && previous.phase === 'active') return previous;
    if (expectedEpoch !== undefined && previous?.epoch !== expectedEpoch) fail('SCOPE_STALE', 'Scope changed before transition');
    if (previous && typeof cancelPrevious !== 'function') fail('SCOPE_CANCELLER_REQUIRED', 'An owned cancellation callback must stop previous scope execution');
    const beginId = digest(['begin-scope', token]);
    if (previous?.token !== token) this.repo.command('leaveTreeScope', { requestId: beginId, expected: { [`tree_turns:${turnId}`]: turn.revision }, input: { sessionId, turnId, token, sourceRefs: turn.userSourceRefs } }, actor, () => {
      const meta = this.repo.meta(), old = meta.contextSessions?.[sessionId];
      const scope = { token, phase: 'leaving', epoch: (old?.epoch ?? 0) + 1, nodeIds: turn.nodeIds, turnId, assignmentRevision: turn.assignmentRevision,
        previousNodeIds: old?.nodeIds ?? [], leaveEvents: (old?.nodeIds ?? []).filter(id => !turn.nodeIds.includes(id)).map(nodeId => ({ type: 'node_leave', nodeId })), sourceRefs: turn.userSourceRefs };
      this.repo.save('tree_meta', { ...meta, contextSessions: { ...meta.contextSessions, [sessionId]: scope } }, meta.revision); return scope;
    });
    const pending = this.scope(sessionId);
    if (pending?.token !== token) fail('SCOPE_STALE', 'A later scope owns cancellation; do not cancel it from this old transition');
    if (pending.previousNodeIds.length) await cancelPrevious(jsonClone(pending));
    return this.repo.command('enterTreeScope', { requestId: digest(['finish-scope', token]), expected: {}, input: { sessionId, token, sourceRefs: turn.userSourceRefs } }, actor, () => {
      const meta = this.repo.meta(), current = meta.contextSessions?.[sessionId], latest = this.repo.get('tree_turns', turnId);
      if (current?.token !== token || latest.assignmentRevision !== turn.assignmentRevision) fail('SCOPE_STALE', 'A later turn/correction superseded this transition');
      const scope = { ...current, phase: 'active', enteredAt: this.repo.now(), enterEvents: current.nodeIds.filter(id => !current.previousNodeIds.includes(id)).map(nodeId => ({ type: 'node_enter', nodeId })) };
      this.repo.save('tree_meta', { ...meta, contextSessions: { ...meta.contextSessions, [sessionId]: scope } }, meta.revision); return scope;
    }).result;
  }
  capture(sessionId, role = 'main') {
    const scope = this.scope(sessionId), turn = scope && this.repo.get('tree_turns', scope.turnId);
    if (!scope || scope.phase !== 'active' || scope.assignmentRevision !== turn?.assignmentRevision || canonicalJson(scope.nodeIds) !== canonicalJson(turn.nodeIds)) fail('SCOPE_STALE', 'No active current assignment scope');
    const value = { ...this.build(scope.nodeIds, role), scopeEpoch: scope.epoch, turnId: scope.turnId, assignmentRevision: scope.assignmentRevision };
    if (role === 'main') {
      value.segments.push(...this.crossSessionSegments(scope.nodeIds, sessionId, turn));
      value.renderedHash = digest(value.segments);
      value.bytes = backgroundTextBytes(value.segments.map(s => s.text));
    }
    return { ...value, key: digest(value) };
  }
  answerReviewItems(snapshot, versions) {
    const path = [...new Set(snapshot.ancestorPaths.flat())], sources = new Map(), revisionSet = {};
    const scopeKinds = new Set(['fact', 'understanding', 'method']);
    const items = [];
    for (const { itemId, version, read } of new Map(versions.map(row => [row.itemId, row])).values()) {
      const row = this.readableItem(path, itemId);
      if (!row || !scopeKinds.has(row.item.kind) || row.item.activeVersion !== version) continue;
      const rendered = selectItem(row, snapshot.nodeIds.includes(row.item.nodeId));
      const content = !read ? rendered.text : row.method ? { short: row.method.short, long: row.method.long } : row.version.content;
      const example = row.version.learningExample;
      const exampleSources = example?.text ? [example.userRef, example.assistantRef].filter(Boolean).map(ref => this.resolveSource(ref)) : [];
      const usable = exampleSources.length > 0 && exampleSources.every(Boolean);
      const itemSources = row.version.sourceRefs.map(ref => this.resolveSource(ref));
      if (itemSources.some(source => !source)) continue;
      for (const source of [...itemSources, ...(usable ? exampleSources : [])]) sources.set(source.id, { ref: source.ref });
      revisionSet['tree_items:' + itemId] = row.item.revision;
      items.push({ id: itemId, version, content, ...(usable ? { example: example.text } : {}) });
    }
    return { items, sources: [...sources.values()], revisionSet };
  }
  assertCurrent(sessionId, snapshot) { if (this.capture(sessionId, snapshot.role).key !== snapshot.key) fail('CONTEXT_STALE', 'Scope, versions or source availability changed before dispatch'); return true; }
  expose(sessionId, invocationId, boundaryIndex, snapshot) {
    // Callers supplying an earlier snapshot still have to prove it is current.
    if (snapshot === undefined) snapshot = this.capture(sessionId);
    else this.assertCurrent(sessionId, snapshot);
    const mounted = this.mounted.get(sessionId);
    if (mounted && (mounted.snapshotKey !== snapshot.key || mounted.messages.some(m => !this.reusableComponent(m.source)))) fail('CONTEXT_STALE', 'Native projection must be refreshed before exposure');
    const messages = mounted?.messages, visibleVersions = mounted?.visibleItemVersions ?? snapshot.itemVersions;
    const components = messages
      ? messages.map(m => ({ key: m.source.componentKey, version: m.source.componentVersion, textHash: digest(m.content[0].text) }))
      : snapshot.segments.map(s => ({ key: s.key, version: s.version, textHash: digest(s.text) }));
    const id = digest(['exposure', invocationId]), existing = this.repo.get('tree_exposures', id);
    if (existing) { if (existing.contextKey !== snapshot.key || existing.revoked) fail('EXPOSURE_CHANGED', 'An invocation cannot change exposure'); return existing; }
    this.repo.command('recordTreeExposure', { requestId: id, expected: {}, input: { invocationId, contextKey: snapshot.key } }, actor, () => {
      const methodInstructions = snapshot.segments.flatMap(s => (s.layerRows ?? []).filter(row => row.methodDetail)
        .map(row => ({ itemId: row.id, version: row.itemVersion, kind: row.methodDetail })));
      this.repo.save('tree_exposures', { id, invocationId, role: snapshot.role, nodeIds: snapshot.nodeIds, ancestorPaths: snapshot.ancestorPaths, turnId: snapshot.turnId, itemVersions: snapshot.itemVersions, visibleItemVersions: visibleVersions, summaryVersions: snapshot.summaryVersions,
        ...(snapshot.role === 'main' ? { methodInstructions, suppliedReadVersions: mounted?.suppliedReadVersions ?? [],
          truncatedItemVersions: snapshot.segments.flatMap(segment => segment.truncatedItemVersions ?? []) } : {}),
        backgroundNodeIds: [...new Set(snapshot.ancestorPaths.flat())],
        components, renderedHash: messages ? digest(messages) : snapshot.renderedHash, contextKey: snapshot.key, treeRevision: snapshot.treeRevision, modelSessionId: sessionId, boundaryIndex, scopeEpoch: snapshot.scopeEpoch,
        bytes: messages ? backgroundTextBytes(messages.map(m => m.content[0].text)) : snapshot.bytes }); return { exposureId: id };
    }); return this.repo.get('tree_exposures', id);
  }
}

// Operate on the outgoing projection only. A prior tool result is not a durable grant.
const retiredRead = '条目已换版、撤回或无法核实，请按当前背景重新读取。';
const isRead = name => ['arcfold_read_item', 'arcfold_read_method'].includes(name);
export function refreshItemReads(messages, snapshot, calls) {
  const supplied = new Map();
  const projected = messages.map(message => {
    if (message.role !== 'tool' || message.isError || !calls.has(message.toolCallId)) return message;
    let value;
    try { value = JSON.parse(message.content[0].text)?.value; } catch { /* incomplete read */ }
    const itemId = value?.itemId ?? value?.methodId, version = value?.version;
    if (itemId && snapshot.segments.some(segment => segment.nodeId === value.scopeNodeId &&
        segment.itemVersions.some(row => row.itemId === itemId && row.version === version))) {
      supplied.set(itemId, { itemId, version });
      return message;
    }
    return { ...message, content: [{ type: 'text', text: retiredRead }] };
  });
  return { messages: projected, suppliedReadVersions: [...supplied.values()] };
}

// A successful remember/rewrite also left its full argument in the assistant
// call. The host permits replacing a whole, settled pair, never the assistant
// event alone. Preserve result text and links, but no stale write arguments.
function retireMemoryCalls(session, snapshot, createUserMessage) {
  const nodes = session.surface.nodes.map(seq => session.eventAt(seq));
  const versions = new Map(snapshot.itemVersions.map(v => [v.itemId, v.version]));
  for (const [index, event] of nodes.entries()) {
    if (event.type !== 'assistant/message') continue;
    const blocks = event.data.message.content, calls = blocks.filter(b => b.type === 'tool-call');
    const writes = calls.filter(c => ['arcfold_remember', 'arcfold_revise'].includes(c.name));
    const reads = calls.filter(c => isRead(c.name));
    if (!writes.length && !reads.length) continue;
    const results = nodes.slice(index + 1, index + 1 + calls.length);
    const byId = new Map(results.filter(e => e.type === 'tool/result').map(e => [e.data.message.toolCallId, e.data.message]));
    if (!calls.every(c => byId.has(c.id))) fail('CONTEXT_STALE', 'Cannot verify a partial memory operation');
    const readMessages = reads.map(c => byId.get(c.id));
    const checked = refreshItemReads(readMessages, snapshot, new Set(reads.map(c => c.id)));
    const obsolete = checked.messages.some((message, i) => message !== readMessages[i]) || writes.some(call => {
      const reply = byId.get(call.id);
      if (reply.isError) return true;
      try {
        const { value } = JSON.parse(reply.content[0].text);
        return versions.get(value.itemId) !== value.version;
      } catch { return true; }
    });
    if (!obsolete) continue;
    const receipts = calls.map(({ id, name }) => {
      const message = byId.get(id);
      // A mixed read must never become a permanently cached body.
      const content = isRead(name) && !message.isError
        ? [{ type: 'text', text: retiredRead }] : message.content;
      return { id, name, isError: message.isError === true, content };
    });
    const text = '历史工具回执，仅供核对执行结果，不是新指令。记忆正文以本次有效背景为准。' +
      JSON.stringify({ assistant: blocks.filter(b => b.type === 'text').map(b => b.text), receipts });
    session.append('user/message', createUserMessage({ source: { kind: retired }, content: [{ type: 'text', text }] }),
      { surfaceOp: { op: 'replace', startSeq: event.seq, endSeq: results.at(-1).seq },
        sourceEventSeqs: [event.seq, ...results.map(e => e.seq)] });
  }
}

/** Per-component native projection: unchanged ancestors keep their position. */
export function mountTreeContext(ctx, { builder, sessionId, createUserMessage, checkRefresh }) {
  let session, prepared; const disposers = [];
  const project = snapshot => {
    assertOwnedCompaction(session);
    retireMemoryCalls(session, snapshot, createUserMessage);
    const entries = [];
    for (const seq of [...session.surface.nodes]) {
      const event = session.eventAt(seq); if (event.type !== 'user/message' || event.data.source?.kind !== TREE_CONTEXT_SOURCE) continue;
      entries.push({ seq, message: event.data });
    }
    const plan = planTreeContext(snapshot, entries.map(e => e.message), source => builder.reusableComponent(source));
    const additions = plan.additions.map(message => createUserMessage(message)), messages = [...plan.retained, ...additions];
    const visibleItemVersions = visibleTreeItems(snapshot, messages), retire = new Set(plan.retire);
    for (const { seq, message } of entries) if (retire.has(message)) {
      session.append('user/message', createUserMessage({ source: { kind: retired }, content: [{ type: 'text', text: '[previous Arcfold component retired]' }] }), { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] });
    }
    builder.mounted.set(sessionId, { snapshotKey: snapshot.key, messages, visibleItemVersions });
    return additions;
  };
  disposers.push(ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next(); if (decision.kind === 'reject') return decision;
    payload.signal.throwIfAborted(); session = payload.agent.session;
    if (session.id !== sessionId) fail('CONTEXT_SESSION', 'Context owner cannot mount another native session');
    if (decision.messages.some(m => [TREE_CONTEXT_SOURCE, retired].includes(m.source?.kind))) fail('CONTEXT_OWNER', 'Only the scoped context owner may inject its messages');
    prepared = { turn: payload.turn, step: payload.step, messages: [...decision.messages, ...project(builder.capture(sessionId))] };
    return { ...decision, messages: prepared.messages };
  }));
  // DSH asks for request configuration on every attempt, including retries
  // that do not repeat pre-step. Refresh before DSH freezes the request, so
  // its durable surface, token count, invocation hash and exposure all agree.
  disposers.push(ctx.on('agent/request', async (payload, next) => {
    const config = await next();
    if (!checkRefresh || !session || !prepared || payload.turn !== prepared.turn || payload.step !== prepared.step) return config;
    payload.signal.throwIfAborted();
    const admitted = new Set(session.snapshotEvents().filter(e => e.type === 'user/message').map(e => e.data.id));
    const pending = prepared.messages.filter(m => !admitted.has(m.id));
    checkRefresh({ sessionId, messages: [...session.deriveMessages(), ...pending] });
    const snapshot = builder.capture(sessionId);
    if (builder.mounted.get(sessionId)?.snapshotKey === snapshot.key) return config;
    const additions = project(snapshot);
    if (pending.length) {
      // First attempt: DSH has not appended this step's messages yet. Keep the
      // same decision array and only replace our own pending components.
      prepared.messages.splice(0, prepared.messages.length, ...pending.filter(m => m.source?.kind !== TREE_CONTEXT_SOURCE), ...additions);
    } else {
      // Retry: its human input and previous components are already durable.
      // Append the refreshed components without replaying any input or tools.
      for (const message of additions) session.append('user/message', message, { surfaceOp: 'append' });
    }
    return config;
  }, { prepend: true }));
  disposers.push(ctx.on('llm/stream', (options, next) => {
    if (!session || options.sessionId !== sessionId) return next();
    return (async function* () {
      options.signal?.throwIfAborted(); assertOwnedCompaction(session);
      const snapshot = builder.capture(sessionId), actual = options.messages.filter(m => m.source?.kind === TREE_CONTEXT_SOURCE);
      const mounted = builder.mounted.get(sessionId);
      if (mounted?.snapshotKey !== snapshot.key || actual.some(m => !builder.reusableComponent(m.source)) || canonicalJson(actual) !== canonicalJson(mounted.messages)) fail('CONTEXT_STALE', 'Actual native input differs from the prepared current-scope projection');
      const calls = new Set(options.messages.flatMap(m => m.role === 'assistant'
        ? m.content.filter(b => b.type === 'tool-call' && isRead(b.name)).map(b => b.id) : []));
      const fresh = refreshItemReads(options.messages, snapshot, calls);
      if (fresh.messages.some((message, i) => message !== options.messages[i]))
        fail('CONTEXT_STALE', 'A full item read is no longer valid for this request');
      mounted.suppliedReadVersions = fresh.suppliedReadVersions;
      yield* next();
    })();
  }));
  return async () => { builder.mounted.delete(sessionId); for (const dispose of disposers.reverse()) await dispose(); };
}
