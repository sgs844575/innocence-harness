import { randomUUID } from "node:crypto";
import type { HookRunObserver } from "@innocenceharness/plugin-hooks";
import type {
  HookHistoryClear, HookHistoryRef, HookHistoryRow, HookHistorySnapshot,
} from "../shared/hookHistoryIpc";
import { HookHistoryLog } from "./hookHistoryLog";
import { completeHook, confirmFeedback, hookDetails, hookSession, type HookOwner } from "./hookHistoryProjection";

export type HookObserverFactory = (
  source: HookHistoryRow["source"], plugin?: string,
) => HookRunObserver | undefined;

interface Ports {
  session: (id: string) => HookOwner | undefined;
  changed: (revision: number) => void;
  now?: () => number;
  monotonic?: () => number;
}

/** 共享的是本次应用内的记录。每次装配单独固定会话、路由和配置来源。 */
export function createHookHistoryHost(ports: Ports) {
  const log = new HookHistoryLog();
  const now = ports.now ?? Date.now;
  const clock = ports.monotonic ?? (() => performance.now());
  let revision = 0, serial = 0;
  let disposed = false;
  let queried = false;

  function changed() {
    if (disposed) return;
    revision++;
    try { ports.changed(revision); } catch { /* 无窗口时照常保留记录。 */ }
  }

  function session(id: string) {
    if (disposed) return;
    const chat = ports.session(id);
    return chat && chat.id === id && Number.isSafeInteger(chat.createdAt) && chat.createdAt >= 0 ? chat : undefined;
  }

  function scope(sessionId: string, routeId: string, currentMessageId?: () => string | undefined): HookObserverFactory {
    let createdAt: number | undefined;
    try { createdAt = session(sessionId)?.createdAt; } catch { /* 装配不依赖记录可用。 */ }
    const owner = () => {
      if (createdAt === undefined) return;
      try {
        const chat = session(sessionId);
        if (chat?.createdAt === createdAt) return chat;
      } catch { /* 不能核实时绝不向同号新会话写入。 */ }
    };
    return (source, plugin) => ({
      open(info) {
        if (!owner()) return;
        const details = hookDetails(info, routeId, source, plugin);
        if (!details) return;
        let id: string | undefined;
        let start: number | undefined;
        let closed = false;
        const make = (): HookHistoryRow => ({
          ...details, id: String(++serial), startedAt: now(), status: "run", feedback: "unreported",
        });
        return {
          started() {
            if (closed || id || !owner()) return;
            const row = make();
            if (!log.insert(sessionId, createdAt!, row)) {
              closed = true;
              return;
            }
            id = row.id;
            start = clock();
            changed();
          },
          finish(outcome) {
            if (closed) return;
            closed = true;
            const chat = owner();
            if (!chat) return;
            const held = id && log.get(sessionId, id);
            if (id && !held) return;
            // 先生成完整快照再更新原记录，避免半条完成事件被读到。
            const row = held ? { ...held } : make();
            if (start !== undefined) row.durationMs = Math.max(0, Math.round(clock() - start));
            row.clearToken = randomUUID();
            try { completeHook(row, outcome, chat, currentMessageId); }
            catch {
              row.status = start === undefined ? "launch" : "failed";
              row.feedback = row.event === "sessionStop" ? "noFeed" : "unreported";
            }
            if (held) {
              Object.assign(held, row);
              log.finish(sessionId, held);
            } else if (!log.insert(sessionId, chat.createdAt, row)) return;
            id = row.id;
            changed();
          },
          feedback(value) {
            if (!closed || !id) return;
            const chat = owner(), row = log.get(sessionId, id);
            if (chat && row && confirmFeedback(row, value, chat, currentMessageId)) changed();
          },
        };
      },
    });
  }

  function prune() {
    for (const [id, bucket] of log.entries()) {
      if (session(id)?.createdAt !== bucket.createdAt) log.drop(id);
    }
  }

  function read(target: string | HookHistoryRef | null, active?: HookHistoryRef): HookHistorySnapshot {
    if (disposed) throw new Error("History unavailable");
    queried = true;
    prune();
    const id = typeof target === "string" ? target : target?.sessionId;
    const current = id ? session(id) : undefined;
    const selected = current && (typeof target === "string" || target?.createdAt === current.createdAt)
      ? hookSession(current) : null;
    // 从空的当前会话去看别处的记录后，仍可切回来，但不能复用已经失效的身份。
    const sessions = selected ? [selected] : [];
    const original = active && session(active.sessionId);
    const keep = original && original.createdAt === active?.createdAt ? original : undefined;
    if (keep && selected?.sessionId !== keep.id) sessions.unshift(hookSession(keep));
    for (const [key] of [...log.entries()].reverse()) {
      if (key === selected?.sessionId || key === keep?.id) continue;
      const chat = session(key);
      if (chat) sessions.push(hookSession(chat));
    }
    const rows = selected ? structuredClone(log.rows(selected.sessionId)) : [];
    return { revision, sessions, selected, expired: target !== null && !selected, rows };
  }

  function clear(request: HookHistoryClear, active?: HookHistoryRef) {
    const { sessionId, createdAt, tokens } = request;
    const ref = { sessionId, createdAt };
    // 先完成所有可能失败的读取。提交后不再回查其他会话，以免“失败”已经删除记录。
    const snapshot = read(ref, active);
    if (snapshot.expired) return snapshot;
    const approved = new Set(tokens);
    const rows = snapshot.rows.filter(row => !row.clearToken || !approved.has(row.clearToken));
    const cleared = log.clear(sessionId, approved);
    if (!cleared) throw new Error("Records unavailable");
    const committed = { ...snapshot, rows, revision: revision + 1, cleared };
    changed();
    return committed;
  }

  function refresh() {
    if (disposed) return;
    prune();
    // 选中的会话可能尚无记录，删除或改名也应使空页失效。
    if (queried) changed();
  }

  return {
    scope, read, clear, refresh,
    dispose() {
      disposed = true;
      log.dispose();
    },
  };
}
