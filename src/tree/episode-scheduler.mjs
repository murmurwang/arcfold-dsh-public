import { digest } from './contracts.mjs';
import * as cognition from './cognition.mjs';
import { processBatch, researchRoot } from './episode-processing.mjs';

const STATE = 'tree_episode_state', EVENT = 'tree_episode_events', TASK = 'tree_episode_tasks';
const GLOBAL = 'episode-v1', IDLE = 600000;
const ends = ['failed', 'interrupted', 'settled'];
const unique = values => [...new Set(values)];
const order = (a, b) => a.seq - b.seq;
const relevant = change => change.origin !== 'space' &&
  !['evidence', 'conversation', 'complete', 'collapse', 'status'].includes(change.kind);

export class EpisodeScheduler {
  constructor({ repo, resolveSource, invoke, allow, now = () => Date.parse(repo.now()), maxBytes,
    core = cognition, reader, research }) {
    Object.assign(this, { repo, resolveSource, invoke, allow, now, maxBytes, core, reader, research });
    this.active = new Set();
  }
  get state() { return this.repo.get(STATE, GLOBAL); }
  ensure() { if (!this.state) this.initialize(); }
  get events() { return this.repo.list(EVENT).sort(order); }
  get tasks() { return this.repo.list(TASK); }
  root(id) { const path = this.repo.ancestors(id); return (path[1] ?? path[0]).id; }
  save(kind, row, changes) {
    return this.repo.transaction(() => this.repo.save(kind, { ...row, ...changes }, row.revision ?? null));
  }
  patch(task, changes) {
    Object.assign(task, this.save(TASK, task, changes));
  }
  initialize() {
    const existing = this.state;
    if (!existing) {
      const ids = this.repo.list('tree_nodes', n => !n.deleted).map(n => n.id);
      const counts = new Map();
      for (const item of this.core.learningView(this.repo, { purpose: 'space', nodeIds: ids, resolveSource: this.resolveSource, allow: this.allow })) {
        const root = this.root(item.nodeId);
        counts.set(root, (counts.get(root) ?? 0) + 1);
      }
      const cursor = this.core.changesSince(this.repo, 0).cursor;
      this.save(STATE, { id: GLOBAL }, { seq: 0, cursor, idleSince: this.now(), epoch: 1, pending:
        [...counts].filter(([, n]) => n >= 2).map(([rootId]) => ({ rootId, kind: 'initial', seq: 0 })) });
    } else if (existing.idleSince === null) this.save(STATE, existing, { idleSince: this.now(), epoch: existing.epoch + 1 });
    const turns = this.repo.list('tree_turns', t => ends.includes(t.status)).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    const through = new Map(this.repo.list('tree_nodes').map(n => [n.id, turns.findIndex(t => t.id === n.learnedThroughTurnId)]));
    const seen = new Set(this.events.map(e => e.id));
    const inFlight = new Set(this.repo.list('tree_jobs',j => j.role === 'learning' && j.trigger?.kind === 'learning_checkpoint' &&
      ['queued','prepared','submitted','unknown','result_received','validated'].includes(j.status))
      .flatMap(j => j.input.turns.map(t => t.turnId)));
    turns.forEach((turn, i) => {
      if (!seen.has(this.eventId(turn))) this.record(turn, inFlight.has(turn.id) || !existing && turn.status === 'settled' && turn.nodeIds.every(id => through.get(id) >= i));
    });
    for (const task of this.tasks) if (task.status === 'running') this.patch(task, { status: 'ready', recovered: true });
  }
  activity(id, active) {
    this.ensure();
    if (active) this.active.add(id);
    else if (!this.active.delete(id)) return;
    const state = this.state;
    if (state && (!this.active.size || state.idleSince !== null))
      this.save(STATE, state, { idleSince: this.active.size ? null : this.now(), epoch: state.epoch + 1 });
  }
  eventId(t) { return digest(['episode', t.id, t.assignmentRevision ?? 1]); }
  record(t, historical = false) {
    if (!ends.includes(t.status) || !t.nodeIds.length || t.inputCommitted === false) return;
    this.ensure();
    const id = this.eventId(t);
    if (this.repo.get(EVENT, id)) return;
    const refs = t.experienceRefs ?? t.userSourceRefs;
    const calls = refs.flatMap(ref => {
      let source;
      try { source = this.resolveSource(ref); } catch { return []; }
      return source?.origin === 'tool-call' ? source.content.map(c => c.id).filter(Boolean) : [];
    });
    const requests = new Set(this.repo.list('tree_jobs', j => j.role === 'main' && j.trigger?.turnId === t.id)
      .flatMap(j => j.invocationIds));
    const exposures = this.repo.list('tree_exposures', e => requests.has(e.invocationId)).map(e => ({
      id: e.id, requestId: e.invocationId, candidates:e.itemVersions ?? null,
      versions:e.visibleItemVersions ?? null, truncated:e.truncatedItemVersions ?? null,
      read: e.itemReadVersions ?? null, supplied:e.suppliedReadVersions ?? null, paths: e.ancestorPaths ?? null
    }));
    this.append({ id, turnId: t.id, sessionId: t.sessionId, nodeIds: t.nodeIds, paths: t.ancestorPaths ?? null,
      at: t.startedAt, end: t.status, refs, calls, exposures, historical });
  }
  append(row) {
    this.repo.transaction(() => {
      const state = this.state, seq = state.seq + 1;
      this.repo.save(EVENT, { ...row, seq });
      this.repo.save(STATE, { ...state, seq }, state.revision);
    });
  }
  late(sessionId, source) {
    const id = digest(['late', sessionId, source.id]);
    if (!source.toolCallId || this.repo.get(EVENT, id)) return;
    const original = this.events.findLast(e => e.sessionId === sessionId && e.calls?.includes(source.toolCallId));
    if (!original || original.refs.some(r => r.sha256 === source.ref.sha256)) return;
    this.append({ id, turnId: original.turnId, sessionId, nodeIds: original.nodeIds, paths: original.paths,
      at: source.at ?? null, refs: [source.ref], lateFor: source.toolCallId, end: source.isError ? 'failed' : 'returned' });
  }
  enqueue(kind, key, data) {
    const id = digest([GLOBAL, kind, key]);
    return this.repo.get(TASK, id) ?? this.save(TASK, { id }, { kind, status: 'ready', cutoff: this.state.seq, ...data });
  }
  boundary(reason, nodeIds = null) {
    if (!['switch', 'complete', 'compact', 'idle'].includes(reason)) return;
    this.ensure();
    this.collect();
    const cutoff = this.state.seq, groups = new Map();
    for (const e of this.events) {
      if (e.seq > cutoff || e.batch || e.historical || nodeIds && !e.nodeIds.some(n => nodeIds.includes(n))) continue;
      const key = digest([e.nodeIds, e.paths]);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(e);
    }
    for (const events of groups.values()) this.repo.transaction(() => {
      const eventIds = events.map(e => e.id);
      const task = this.enqueue('read', eventIds, { reason, cutoff, eventIds });
      for (const e of events) this.repo.save(EVENT, { ...e, batch: task.id }, e.revision);
    });
    for (const t of this.tasks) if (t.status === 'gap' && (!nodeIds || t.nodeIds.some(n => nodeIds.includes(n))))
      this.patch(t, { status: 'ready' });
  }
  retry(id) {
    const t = this.repo.get(TASK, id);
    if (t?.status !== 'failed') return;
    if (this.repo.list('tree_jobs',j => j.trigger?.taskId === id && ['unknown','submitted'].includes(j.status)).length) return;
    this.patch(t, { status: 'ready', retries: (t.retries ?? 0) + 1 });
  }
  collect() {
    const state = this.state;
    const { cursor, changes } = this.core.changesSince(this.repo, state.cursor);
    if (cursor === state.cursor && !changes.length) return;
    const pending = [...state.pending];
    for (const c of changes) {
      if (relevant(c)) pending.push(c);
      if (!c.itemId || !Number.isInteger(c.cutoff) || c.cutoff >= state.seq) continue;
      const version = this.repo.get('tree_item_versions',digest(['item_version',c.itemId,c.version]));
      if (!version?.questions?.length) continue;
      const item = version;
      const origins = new Set([...(c.sourceRefs ?? []), ...(item?.sourceRefs ?? [])].map(r => r.sha256));
      for (const e of this.events) {
        if (!e.batch || this.repo.get(TASK,e.batch)?.status === 'ready' || e.seq <= c.cutoff || e.refs.some(r => origins.has(r.sha256))) continue;
        this.enqueue('read', ['gap', e.id, c.itemId, c.version], { status: 'gap', nodeIds: e.nodeIds,
          eventIds: [e.id], reason: 'gap', only: { id: c.itemId, version: c.version }, extracted: true });
      }
    }
    this.save(STATE, state, { pending, cursor });
  }
  due() {
    const s = this.state;
    return !this.active.size && s.idleSince !== null && this.now() - s.idleSince >= IDLE && s.done !== s.epoch;
  }
  drain() {
    if (!this.running) this.running = this.run().finally(() => { this.running = null; });
    return this.running;
  }
  async execute(t) {
    this.patch(t, { status: 'running' });
    try {
      if (t.kind === 'read') await processBatch(this, t, t.eventIds.map(id => this.repo.get(EVENT, id)));
      else await researchRoot(this, t);
      this.patch(t, { status: 'done', error: null });
    } catch (e) {
      this.patch(t, { status: 'failed', error: e.code ?? 'episode_failure', unread: e.unread ?? [] });
    }
    this.collect();
  }
  async run() {
    this.ensure();
    this.collect();
    const completed = Object.fromEntries(this.repo.list('tree_nodes', n => !n.deleted && n.status === 'completed' &&
      n.statusOrigin !== 'cascade').map(n => [n.id,n.statusChangedAt ?? n.id]));
    const previous = this.state.completed ?? {};
    const changed = Object.keys(completed).filter(id => previous[id] !== completed[id]);
    if (changed.length) this.boundary('complete',changed);
    if (digest(previous) !== digest(completed)) this.save(STATE,this.state,{ completed });
    const epoch = this.due() ? this.state.epoch : null;
    if (epoch !== null) this.boundary('idle');
    for (;;) {
      const task = this.tasks.find(t => t.status === 'ready' && t.kind !== 'space');
      if (!task) break;
      await this.execute(task);
    }
    if (epoch === null || !this.due() || this.state.epoch !== epoch) return;
    const pending = this.state.pending;
    for (const rootId of unique(pending.map(c => c.rootId))) {
      if (!this.due() || this.state.epoch !== epoch) return;
      const changes = pending.filter(c => c.rootId === rootId);
      const interrupted = this.tasks.find(x => x.kind === 'space' && x.rootId === rootId && ['failed','ready'].includes(x.status));
      if (interrupted?.status === 'failed') this.retry(interrupted.id);
      const task = interrupted ? this.repo.get(TASK,interrupted.id) : this.enqueue('space', [rootId, epoch], { rootId, changes });
      if (task.status === 'ready') await this.execute(task);
      const state = this.state;
      if (task.status === 'done') this.save(STATE, state, { pending: state.pending.filter(c =>
        c.rootId !== rootId || !task.changes.some(old => old.seq === c.seq)) });
    }
    const s = this.state;
    if (s.epoch === epoch) this.save(STATE, s, { done: epoch });
  }
}
