import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  samePendingRequest, type PendingRequestItem, type PendingRequestRef,
  type PendingRequestLocation, type PendingRequestsApi, type PendingRequestSnapshot,
} from "../../../../shared/pendingRequestsIpc";
import type { ConnectionTarget } from "../../../../shared/extensionConnectionsIpc";
import type { PendingCards } from "./context";

type Failure = Extract<PendingRequestLocation, { ok: false }>["reason"];
interface Modal { locating?: PendingRequestRef; failedRef?: PendingRequestRef; error?: Failure }

export interface PendingNavigationInput {
  client?: Pick<PendingRequestsApi, "locatePendingRequest">;
  ready: boolean;
  snapshot: PendingRequestSnapshot;
  refresh: () => void;
  latestRevision?: () => number;
  canReplay?: (ref: PendingRequestRef) => Promise<boolean>;
  activeId: string | null;
  auxId?: string;
  inChat: boolean;
  guarded: boolean;
  dispatch: (item: PendingRequestItem) => void;
  onConnections?: (target: ConnectionTarget) => void;
  afterConfirm: (verify: () => Promise<() => void>, fail: () => void) => void;
}

function matchesPage(item: PendingRequestItem, input: PendingNavigationInput) {
  return input.inChat && item.sessionId === (item.surface === "aux" ? input.auxId : input.activeId);
}

function holds(snapshot: PendingRequestSnapshot, ref: PendingRequestRef) {
  return snapshot.items.find(row => samePendingRequest(row, ref));
}

function refOf({ serial, sessionId, kind, requestId }: PendingRequestRef): PendingRequestRef {
  return { serial, sessionId, kind, requestId };
}

/** 定位只复核并选择原请求。所有决定仍由原卡的响应端口执行。 */
export function usePendingNavigation(input: PendingNavigationInput) {
  const { client, activeId, auxId, inChat, snapshot, ready } = input;
  const latest = useRef(input);
  const [modal, show] = useState<Modal>();
  const [target, mark] = useState<PendingRequestItem>();
  const epoch = useRef(0);
  const locating = useRef<PendingRequestRef | undefined>(undefined);
  const focused = useRef<PendingRequestRef | undefined>(undefined);
  const destination = useRef<PendingRequestItem | undefined>(undefined);
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => { latest.current = input; });

  const dismiss = useCallback(() => {
    destination.current = undefined;
    focused.current = undefined;
    mark(undefined);
  }, []);
  const close = useCallback(() => {
    epoch.current++;
    locating.current = undefined;
    show(undefined);
  }, []);
  const open = useCallback(() => {
    const from = document.activeElement;
    if (from instanceof HTMLElement && !from.closest("[data-pending-requests]")) opener.current = from;
    epoch.current++;
    locating.current = undefined;
    show({});
    latest.current.refresh();
  }, []);
  const fail = useCallback((error: Failure, ref?: PendingRequestRef) => {
    epoch.current++;
    locating.current = undefined;
    show({ error, ...(error === "unavailable" && ref && { failedRef: refOf(ref) }) });
    latest.current.refresh();
  }, []);

  useLayoutEffect(() => () => { epoch.current++; }, [client]);
  useLayoutEffect(() => {
    const current = destination.current;
    if (current && !matchesPage(current, latest.current)) dismiss();
  }, [activeId, auxId, inChat, dismiss]);

  useLayoutEffect(() => {
    const active = locating.current;
    if (!ready) {
      if (active) fail("unavailable", active);
      return;
    }
    if (active) {
      const row = holds(snapshot, active);
      if (!row || row.archived) fail(row ? "archived" : "expired");
    }
    const current = destination.current;
    if (current && !focused.current && !holds(snapshot, current)) {
      dismiss();
      fail("expired");
    }
  }, [snapshot, ready, dismiss, fail]);

  async function locate(item: PendingRequestItem, direct = false) {
    if (!client || locating.current || (!modal && !direct)) return;
    const ref = refOf(item);
    const id = ++epoch.current;
    locating.current = ref;
    show({ locating: ref });
    async function verify(): Promise<PendingRequestLocation> {
      try {
        const result = await client!.locatePendingRequest(ref);
        if (!result.ok) return result;
        if (id !== epoch.current) return { ok: false, reason: "expired" };
        const checked = result.item;
        if (!samePendingRequest(checked, ref) || checked.surface !== item.surface ||
            checked.connectionId !== item.connectionId || checked.connectionCreatedAt !== item.connectionCreatedAt ||
            item.routeId !== checked.routeId || item.taskId !== checked.taskId || item.childId !== checked.childId)
          return { ok: false, reason: "expired" };
        const current = latest.current;
        const live = holds(current.snapshot, ref);
        if (current.ready && !live) return { ok: false, reason: "expired" };
        if (checked.archived || live?.archived) return { ok: false, reason: "archived" };
        if (stale(result.revision)) return { ok: false, reason: "unavailable" };
        if (current.canReplay && !await current.canReplay(ref)) return { ok: false, reason: "expired" };
        return result;
      } catch { return { ok: false, reason: "unavailable" }; }
    }
    function stale(revision: number) {
      const current = latest.current;
      // 通知可能先于新清单抵达。在真正进入前同步读取主机已通知的最高版本。
      return !current.ready || revision < (current.latestRevision?.() ?? current.snapshot.revision);
    }
    function enter(row: PendingRequestItem) {
      if (id !== epoch.current) return;
      close();
      destination.current = row;
      focused.current = undefined;
      mark(row);
      latest.current.dispatch(row);
    }
    const result = await verify();
    if (id !== epoch.current) return;
    if (!result.ok) return fail(result.reason, ref);
    if (stale(result.revision)) return fail("unavailable", ref);
    if (!latest.current.guarded) return enter(result.item);

    // 避免两个弹层同时交互。仅在同意离开编辑器后重新复核，取消时不切换页面。
    locating.current = undefined;
    show(undefined);
    let reason: Failure = "unavailable";
    latest.current.afterConfirm(async () => {
      const next = await verify();
      if (!next.ok || id !== epoch.current) {
        if (!next.ok) reason = next.reason;
        throw new Error("Request unavailable");
      }
      return () => {
        if (id !== epoch.current || stale(next.revision)) throw new Error("Request unavailable");
        enter(next.item);
      };
    }, () => { if (id === epoch.current) fail(reason, ref); });
  }

  const arrived = useCallback((ref: PendingRequestRef) => {
    if (destination.current && samePendingRequest(destination.current, ref)) focused.current = ref;
  }, []);
  const unavailable = useCallback((ref: PendingRequestRef) => {
    if (!destination.current || !samePendingRequest(destination.current, ref) || focused.current) return;
    dismiss();
    fail(holds(latest.current.snapshot, ref) ? "unavailable" : "expired", ref);
  }, [dismiss, fail]);

  async function locateConnection(link: ConnectionTarget, ref: PendingRequestRef) {
    if (locating.current) return;
    if (document.activeElement instanceof HTMLElement) opener.current = document.activeElement;
    const item = holds(latest.current.snapshot, ref);
    if (!item || item.connectionId !== link.connectionId || item.sessionId !== link.sessionId ||
        item.connectionCreatedAt !== link.createdAt || item.kind === "permission") return fail("expired");
    await locate(item, true);
  }
  const backToConnections = useMemo(() => {
    const { connectionId, connectionCreatedAt: createdAt, sessionId } = target ?? {};
    if (!input.onConnections || !connectionId || createdAt === undefined || !sessionId) return;
    return () => {
      if (destination.current !== target) return;
      dismiss();
      latest.current.onConnections?.({ connectionId, createdAt, sessionId });
    };
  }, [target, dismiss, !!input.onConnections]);
  const cards = useMemo<PendingCards | undefined>(() => client ? {
    items: snapshot.items, target, ready, open, arrived, unavailable, dismiss, backToConnections,
  } : undefined, [client, snapshot, ready, target, open, arrived, unavailable, dismiss, backToConnections]);

  return { cards, modal, open, close, locate, locateConnection, opener };
}
