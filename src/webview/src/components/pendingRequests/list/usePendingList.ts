import { useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import type { PendingRequestsApi, PendingRequestSnapshot } from "../../../../../shared/pendingRequestsIpc";

interface ListView {
  phase: "unavailable" | "loading" | "ready" | "failed";
  snapshot: PendingRequestSnapshot;
  refresh: () => void;
  latestRevision?: () => number;
}

const empty: PendingRequestSnapshot = { revision: 0, items: [] };

/** 一次只读一份清单。读取期间收到的所有更新，共用下一次核对。 */
function pendingList(client?: PendingRequestsApi) {
  const watchers = new Set<() => void>();
  let state: ListView = { phase: client ? "loading" : "unavailable", snapshot: empty, refresh, latestRevision: () => required };
  let close: (() => void) | undefined;
  let epoch = 0;
  let required = 0;
  let loading = false;
  let live = false;
  const publish = (phase: ListView["phase"], snapshot = state.snapshot) => {
    state = { ...state, phase, snapshot };
    for (const watch of watchers) watch();
  };

  async function read() {
    if (!client || !live || loading || !close) return;
    const version = required;
    const run = epoch;
    loading = true;
    if (state.phase !== "ready") publish("loading");
    try {
      const next = await client.listPendingRequests();
      if (run !== epoch) return;
      if (!Number.isSafeInteger(next?.revision) || !Array.isArray(next.items)) throw new Error();
      if (next.revision < required) {
        // 没有后续通知时避免对异常宿主反复重试，保留最后正确的一版。
        if (required === version) publish("failed");
        return;
      }
      required = next.revision;
      publish("ready", next);
    } catch {
      if (run === epoch && version === required) publish("failed");
    } finally {
      if (run === epoch) {
        loading = false;
        if (required > version && required > state.snapshot.revision) void read();
      }
    }
  }

  function refresh() {
    if (!client || !live) return;
    if (!close) {
      const run = ++epoch;
      try {
        close = client.onPendingRequestsChanged(revision => {
          if (run !== epoch || !Number.isSafeInteger(revision) || revision <= required) return;
          required = revision;
          void read();
        });
      } catch {
        epoch++;
        publish("failed");
        return;
      }
    }
    void read();
  }

  function connect() {
    live = true;
    refresh();
    return () => {
      live = false;
      epoch++;
      loading = false;
      const stop = close;
      close = undefined;
      stop?.();
    };
  }

  return {
    connect, snapshot: () => state,
    subscribe(watch: () => void) {
      watchers.add(watch);
      return () => { watchers.delete(watch); };
    },
  };
}

export function usePendingList(client?: PendingRequestsApi): ListView {
  const store = useMemo(() => pendingList(client), [client]);
  const state = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  useLayoutEffect(() => store.connect(), [store]);
  return state;
}
