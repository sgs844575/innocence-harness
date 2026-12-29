import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { ApprovalCommand, ApprovalResult, PendingApprovalView } from "../../../shared/pendingApprovalIpc";
import type {
  PendingInputView, PendingRecoveryCommand, PendingRecoveryList, PendingRecoveryResult,
} from "../../../shared/pendingRecoveryIpc";
import { api, hasBridge } from "../lib/ipc";
import { createApprovalTickets, sameApprovalTarget } from "./pendingApproval";

export type PendingRecoveryItem = PendingInputView | PendingApprovalView;

export interface PendingRecoveryState {
  items: PendingRecoveryItem[];
  unavailable: boolean;
  loading: boolean;
  busyId: string | null;
  refresh(): void;
  run(item: PendingRecoveryItem, action: "send" | "discard"): Promise<PendingRecoveryResult | undefined>;
  approval?(item: PendingApprovalView, action: ApprovalCommand["action"], ticket?: string): Promise<ApprovalResult | undefined>;
}

type Mark = { version: string; state: "removed" | "uncertain" | "expired" };

function orderedItems({ items, approvals = [] }: Extract<PendingRecoveryList, { ok: true }>, sessionId: string) {
  if (items.some((item) => item.kind !== "queue" && item.kind !== "steer") ||
      approvals.some((item) => item.kind !== "approval")) throw new Error("Invalid recovery list");
  const rows = [...items, ...approvals].filter((item) => item.sessionId === sessionId);
  const ordered = rows.filter((row) => row.order !== undefined).sort((a, b) => a.order! - b.order!);
  // 老消息没有接收序号，按时间穿插，同时保持两批各自的相对顺序。
  const legacy = rows.filter((row) => row.order === undefined);
  const result: PendingRecoveryItem[] = [];
  let i = 0;
  for (const row of ordered) {
    while (i < legacy.length && legacy[i].createdAt <= row.createdAt) result.push(legacy[i++]);
    result.push(row);
  }
  return result.concat(legacy.slice(i));
}

async function submit(input: PendingRecoveryCommand): Promise<PendingRecoveryResult> {
  try {
    if (!hasBridge() || typeof api.pendingRecoveryCommand !== "function") return { ok: false, reason: "unavailable" };
    const result = await api.pendingRecoveryCommand(input);
    if (result?.ok === false) return { ok: false, reason: result.reason };
    const action = input.action === "send" ? "sent" : "discarded";
    if (result?.ok && result.action === action) return { ok: true, action };
  } catch {
    // 丢失回执不能证明未投递。桥的原始异常可能包含本机路径。
  }
  return { ok: false, reason: input.action === "send" ? "uncertain" : "failed" };
}

/** 每次进入会话创建独立状态。旧面板的回调即使在同一会话重新打开后也已失效。 */
function recoverySession(sessionId?: string) {
  const listeners = new Set<() => void>();
  const tickets = createApprovalTickets();
  let marks = new Map<string, Mark>();
  let issued = new Map<string, PendingRecoveryItem>();
  let state: PendingRecoveryState = { items: [], unavailable: false, loading: false, busyId: null, refresh, run, approval };
  let connected = false;
  let streaming = false;
  let sequence = 0;
  let refreshLater = false;

  function update(patch: Partial<PendingRecoveryState>) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }

  function readItems(items: PendingRecoveryItem[]) {
    const next = new Map<string, PendingRecoveryItem>();
    const retained = new Map<string, Mark>();
    const visible: PendingRecoveryItem[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      const { id, version } = item;
      if (typeof id !== "string" || !id || typeof version !== "string" || !version || seen.has(id)) {
        throw new Error("Invalid pending input");
      }
      seen.add(id);
      const mark = marks.get(id);
      let row = item;
      if (mark?.version === version) {
        if (mark.state === "removed") {
          retained.set(id, mark);
          continue;
        }
        row = { ...item, reason: mark.state };
      }
      if (row.reason === "uncertain" || row.reason === "expired") retained.set(id, { version, state: row.reason });
      if (!row.reason && streaming && row.source === "main") row = { ...row, reason: "active" };
      next.set(id, { ...row });
      visible.push({ ...row });
    }
    // 查询暂时缺项不能证明之前的决定没有生效。待核查项只在换版本或显式移除时解锁。
    for (const [id, mark] of marks) {
      if (mark.state === "uncertain" && !seen.has(id)) retained.set(id, mark);
    }
    marks = retained;
    issued = next;
    tickets.reconcile((id) => {
      const row = issued.get(id);
      return row?.kind === "approval" ? row : undefined;
    });
    return visible;
  }

  async function load(id: string, ticket: number) {
    try {
      const result = await api.pendingRecoveryList(id);
      if (!connected || sequence !== ticket) return;
      if (result.ok) {
        update({ items: readItems(orderedItems(result, id)), unavailable: false, loading: false });
        return;
      }
    } catch {
      // 读取失败保留上次可核查的内容，重新取得清单前不能提交。
    }
    if (connected && sequence === ticket) {
      tickets.close();
      update({ unavailable: true, loading: false });
    }
  }

  function refresh() {
    if (!sessionId || !connected) return;
    if (state.busyId !== null) {
      refreshLater = true;
      return;
    }
    const ticket = ++sequence;
    update({ loading: true });
    void load(sessionId, ticket);
  }

  function select(item: PendingRecoveryItem, cancelling = false) {
    if (!connected || !sessionId || item?.sessionId !== sessionId || state.busyId !== null ||
        (!cancelling && (state.loading || state.unavailable))) return;
    const current = issued.get(item.id);
    if (current && current.version === item.version && current.kind === item.kind) return current;
  }

  function begin(id: string) {
    // 先同步锁住整份清单，双击以及跨条目提交都不会再次进入主机。
    const ticket = ++sequence;
    refreshLater ||= state.loading;
    update({ busyId: id });
    return () => connected && sequence === ticket;
  }

  function finish({ id, version }: PendingRecoveryItem, failed: boolean, change?: PendingRecoveryItem | "remove") {
    let items = state.items;
    if (change === "remove") {
      issued.delete(id);
      marks.set(id, { version, state: "removed" });
      items = items.filter((row) => row.id !== id);
    } else if (change) {
      const { reason } = change;
      if (reason === "uncertain" || reason === "expired") marks.set(id, { version, state: reason });
      issued.set(id, { ...change });
      items = items.map((row) => row.id === id ? change : row);
    }
    const reload = refreshLater || failed;
    refreshLater = false;
    update({ items, busyId: null, loading: reload });
    if (reload) refresh();
  }

  async function run(item: PendingRecoveryItem, action: "send" | "discard"): Promise<PendingRecoveryResult | undefined> {
    const current = select(item);
    if (!current || current.kind === "approval" || tickets.busy() || (action !== "send" && action !== "discard")) return;
    if (action === "send" && (streaming || current.source !== "main" || current.reason)) return;
    const { sessionId, id, version } = current;
    const live = begin(id);
    const result = await submit({ sessionId, id, version, action });
    if (!live()) return;
    // 移除失败不能把待核查、过期的原记录改成普通失败。
    if (result.ok) finish(current, false, "remove");
    else if (action === "send" && result.reason !== "failed" && result.reason !== "stale") {
      finish(current, true, { ...current, reason: result.reason });
    } else finish(current, true);
    return result;
  }

  async function approval(
    item: PendingApprovalView, action: ApprovalCommand["action"], ticket?: string,
  ): Promise<ApprovalResult | undefined> {
    const current = select(item, action === "cancel");
    if (current?.kind !== "approval" || !sameApprovalTarget(item, current) || item.reason !== current.reason) return;
    const command = tickets.prepare(current, action, ticket);
    if (!command) return;
    const live = begin(current.id);
    const result = await command();
    if (!live()) return;
    if (result.ok) {
      finish(current, false, result.action === "review" || result.action === "cancelled" ? undefined : "remove");
    } else if (action !== "remove" && action !== "cancel" && result.reason !== "failed" && result.reason !== "stale") {
      finish(current, true, { ...current, reason: result.reason });
    } else finish(current, true);
    return result;
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    connect() {
      if (!sessionId || !hasBridge() || typeof api.pendingRecoveryList !== "function") return;
      connected = true;
      let subscribed = true;
      let unsubscribe: (() => void) | undefined;
      try {
        unsubscribe = api.onPendingRecoveryChanged?.((id) => {
          if (subscribed && id === sessionId) refresh();
        });
      } catch {
        // 通知不可用时仍可直接读取和手动重试。
      }
      const disconnect = () => {
        if (!subscribed) return;
        subscribed = false;
        connected = false;
        sequence++;
        tickets.close();
        window.removeEventListener("pagehide", disconnect);
        try { unsubscribe?.(); } catch { /* 桥已随窗口断开。 */ }
      };
      window.addEventListener("pagehide", disconnect);
      return disconnect;
    },
    configure(running: boolean) {
      streaming = running;
      if (running) tickets.close();
      refresh();
    },
  };
}

export function usePendingRecovery(
  sessionId: string | undefined, streaming: boolean, modelKey: string,
): PendingRecoveryState {
  const session = useMemo(() => recoverySession(sessionId), [sessionId]);
  const state = useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  useLayoutEffect(() => session.connect(), [session]);
  useLayoutEffect(() => session.configure(streaming), [session, streaming, modelKey]);
  return state;
}
