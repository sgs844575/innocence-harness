import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type {
  PendingInputView, PendingRecoveryCommand, PendingRecoveryResult,
} from "../../../shared/pendingRecoveryIpc";
import { api, hasBridge } from "../lib/ipc";

export interface PendingRecoveryState {
  items: PendingInputView[];
  unavailable: boolean;
  loading: boolean;
  busyId: string | null;
  refresh(): void;
  run(item: PendingInputView, action: "send" | "discard"): Promise<PendingRecoveryResult | undefined>;
}

type Mark = { version: string; state: "removed" | "uncertain" | "expired" };
type Issued = { version: string; canSend: boolean };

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
  let marks = new Map<string, Mark>();
  let issued = new Map<string, Issued>();
  let state: PendingRecoveryState = { items: [], unavailable: false, loading: false, busyId: null, refresh, run };
  let connected = false;
  let streaming = false;
  let sequence = 0;
  let refreshLater = false;

  function update(patch: Partial<PendingRecoveryState>) {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  }

  function readItems(items: PendingInputView[]) {
    const next = new Map<string, Issued>();
    const retained = new Map<string, Mark>();
    const visible: PendingInputView[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (item.sessionId !== sessionId) continue;
      const { id, version } = item;
      if (typeof id !== "string" || !id || typeof version !== "string" || !version || seen.has(id)) {
        throw new Error("Invalid pending input");
      }
      seen.add(id);
      const mark = marks.get(id);
      let reason = item.reason;
      if (mark?.version === version) {
        if (mark.state === "removed") {
          retained.set(id, mark);
          continue;
        }
        reason = mark.state;
      }
      if (reason === "uncertain" || reason === "expired") retained.set(id, { version, state: reason });
      if (!reason && streaming && item.source === "main") reason = "active";
      next.set(id, { version, canSend: item.source === "main" && !reason });
      visible.push({ ...item, ...(reason && { reason }) });
    }
    // 同版本的已处理或待核查项不能因旧列表重现而再次发送。只保留这次清单涉及的标记。
    marks = retained;
    issued = next;
    return visible;
  }

  async function load(id: string, ticket: number) {
    try {
      const result = await api.pendingRecoveryList(id);
      if (!connected || sequence !== ticket) return;
      if (result.ok) {
        update({ items: readItems(result.items), unavailable: false, loading: false });
        return;
      }
    } catch {
      // 读取失败保留上次可核查的内容，重新取得清单前不能提交。
    }
    if (connected && sequence === ticket) update({ unavailable: true, loading: false });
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

  async function run(item: PendingInputView, action: "send" | "discard"): Promise<PendingRecoveryResult | undefined> {
    if (!connected || !sessionId || item?.sessionId !== sessionId || state.busyId !== null ||
        state.loading || state.unavailable || (action !== "send" && action !== "discard")) return;
    const { id, version } = item;
    const current = issued.get(id);
    if (!current || current.version !== version || (action === "send" && (streaming || !current.canSend))) return;

    // 先同步锁住整份清单，双击以及跨条目提交都不会再次进入主机。
    const ticket = ++sequence;
    update({ busyId: id });
    const result = await submit({ sessionId, id, version, action });
    if (!connected || sequence !== ticket) return;

    let items = state.items;
    if (result.ok) {
      issued.delete(id);
      marks.set(id, { version, state: "removed" });
      items = items.filter((row) => row.id !== id);
    } else if (action === "send") {
      // 丢弃失败只影响本次移除，不能把原记录的待核查、过期等状态改成普通失败。
      const { reason } = result;
      if (reason === "uncertain" || reason === "expired") marks.set(id, { version, state: reason });
      if (reason !== "failed" && reason !== "stale") {
        items = items.map((row) => row.id === id ? { ...row, reason } : row);
      }
    }
    const reload = refreshLater || !result.ok;
    refreshLater = false;
    update({ items, busyId: null, loading: reload });
    if (reload) refresh();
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
      return () => {
        subscribed = false;
        connected = false;
        sequence++;
        try { unsubscribe?.(); } catch { /* 桥已随窗口断开。 */ }
      };
    },
    configure(running: boolean) {
      streaming = running;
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
