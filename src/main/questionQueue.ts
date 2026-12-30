import type { AskUserQueueRegistry, PendingQuestionRegistry } from "./askUserPort";

interface Turn {
  publish(): void;
  cancel(): void;
}
interface Lane {
  turns: Set<Turn>;
  drain(): void;
}
interface Owner {
  closed: boolean;
  lanes: Map<string, Lane>;
}

// 只有队首正式入册。等待者也需要可独立撤销，不能把已取消的子代理保留在前一个问题的 Promise 链中。
const owners = new WeakMap<PendingQuestionRegistry, Owner>();
function owner(registry: PendingQuestionRegistry): Owner {
  let value = owners.get(registry);
  if (!value) {
    value = { closed: false, lanes: new Map() };
    owners.set(registry, value);
  }
  return value;
}

function next(lane: Lane) {
  const head = lane.turns.values().next().value;
  if (head) queueMicrotask(() => { if (lane.turns.has(head)) head.publish(); });
}

export function enqueueQuestion(
  pending: PendingQuestionRegistry, queues: AskUserQueueRegistry, sessionId: string, turn: Turn,
): (() => void) | undefined {
  const state = owner(pending);
  if (state.closed) return;
  let lane = state.lanes.get(sessionId);
  if (!lane) {
    let resolve!: () => void;
    const idle = new Promise<void>(done => { resolve = done; });
    queues.set(sessionId, idle);
    lane = { turns: new Set(), drain() {
      if (queues.get(sessionId) === idle) queues.delete(sessionId);
      state.lanes.delete(sessionId);
      resolve();
    } };
    state.lanes.set(sessionId, lane);
  }
  lane.turns.add(turn);
  if (lane.turns.size === 1) next(lane);
  return () => {
    const first = lane.turns.values().next().value === turn;
    if (!lane.turns.delete(turn)) return;
    if (!lane.turns.size) lane.drain();
    else if (first) next(lane);
  };
}

export function interruptQuestions(pending: PendingQuestionRegistry, sessionId?: string) {
  const state = owner(pending);
  if (sessionId === undefined) state.closed = true;
  for (const [id, lane] of state.lanes) {
    if (sessionId === undefined || sessionId === id) {
      for (const turn of [...lane.turns]) turn.cancel();
    }
  }
  // 兼容由旧宿主直接登记的卡片。
  for (const [id, entry] of pending) {
    if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
    entry.finish(null);
    if (pending.get(id) === entry) pending.delete(id);
  }
}
