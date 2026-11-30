import { digest } from './contracts.mjs';

export class ConsolidationService {
  constructor({ repository }) { this.repo = repository; }
  departedGoals() {
    // Use durable turn order to distinguish a move to another goal from
    // several independent replies settling in a different order.
    const turns = this.repo.list('tree_turns'), settled = turns.filter(t => t.status === 'settled');
    const byId = new Map(settled.map(t => [t.id, t])), lastOwn = new Map(), open = new Set();
    for (const t of turns) if (t.status === 'open') for (const id of t.nodeIds) open.add(id);
    // Native turn numbers only order turns within a session. If admissions
    // across sessions share a timestamp, use the durable attribution order,
    // not the session id or which of two concurrent replies settled first.
    let ordinals;
    const ordinal = id => {
      if (!ordinals) {
        ordinals = new Map();
        for (const event of this.repo.list('tree_change_events', e => e.commandType === 'applyAttribution')) {
          for (const entity of event.entityIds) if (entity.startsWith('tree_turns:')) ordinals.set(entity.slice('tree_turns:'.length), event.ordinal);
        }
      }
      return ordinals.get(id);
    };
    const order = (a, b) => {
      if (a.sessionId === b.sessionId) return a.nativeTurn - b.nativeTurn;
      const start = a.startedAt.localeCompare(b.startedAt);
      if (start) return start;
      const first = ordinal(a.id), second = ordinal(b.id);
      return first === undefined || second === undefined ? 0 : first - second;
    };
    for (const link of this.repo.list('tree_links', l => l.active)) {
      const turn = byId.get(link.turnId), last = lastOwn.get(link.nodeId);
      if (turn && (!last || order(turn, last) > 0)) lastOwn.set(link.nodeId, turn);
    }
    const result = [];
    for (const node of this.repo.list('tree_nodes', n => !n.deleted && n.status === 'active' && n.lastOwnTurnAt)) {
      const last = lastOwn.get(node.id);
      if (!last || open.has(node.id)) continue;
      if (!node.summaryNameStale && !settled.some(t => !t.nodeIds.includes(node.id) && order(t, last) > 0)) continue;
      result.push(node.id);
    }
    return result;
  }
  dueGoals(at = this.repo.now()) {
    const now = Date.parse(at);
    return this.repo.list('tree_nodes', node => !node.deleted && node.lastOwnTurnAt).filter(node => {
      const timeout = this.repo.ancestors(node.id).reverse().map(goal => this.repo.get('tree_parameters', digest(['parameter', 'leaveTimeoutHours', goal.id])))
        .find(Boolean)?.value ?? 24;
      return now - Date.parse(node.lastOwnTurnAt) >= timeout * 3600000;
    }).map(node => node.id);
  }
}
