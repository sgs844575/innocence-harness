import type {
  ConnectionPanelProps, ConnectionRow, ConnectionSession, ConnectionSessionRef,
  ConnectionsSnapshot, ConnectionTarget, ExtensionConnectionsApi,
} from "../../../../../shared/extensionConnectionsIpc";
import { samePendingRequest, type PendingRequestRef } from "../../../../../shared/pendingRequestsIpc";

type Selection = ConnectionSessionRef | string | null;
export type ShowConfig = (root: string | null, name: string) => boolean;

export interface ConnectionView {
  phase: "loading" | "ready" | "failed";
  data: ConnectionsSnapshot;
  current: ConnectionSessionRef | null;
  checking?: boolean;
  expanded?: string;
  locate?: string;
  notice?: string;
  error?: string;
}

export const sessionRef = ({ sessionId, createdAt }: ConnectionSessionRef) => ({ sessionId, createdAt });
export const identity = (session: ConnectionSessionRef) => JSON.stringify([session.sessionId, session.createdAt]);
const matches = (a: ConnectionSessionRef | null, b: ConnectionSessionRef) =>
  a?.sessionId === b.sessionId && a.createdAt === b.createdAt;

export function retryable(row: ConnectionRow) {
  return row.canRetry && row.users > 0 && (row.state === "backoff" || row.state === "failure");
}

export function activeRequests(row: ConnectionRow, chat: ConnectionSessionRef) {
  return row.requests.filter(ref => ref.sessionId === chat.sessionId && ref.requestId &&
    Number.isSafeInteger(ref.serial) && ref.serial > 0 &&
    (ref.kind === "authorization" ? row.state === "auth" : row.state === "on" && ref.kind === "question"));
}

export function createConnectionState(api: ExtensionConnectionsApi, initial: string | null, target?: ConnectionTarget) {
  const direct = target && (!initial || initial === target.sessionId);
  let selection: Selection = direct ? sessionRef(target) : initial;
  let switchTo = target && !direct ? sessionRef(target) : null;
  let locate = target?.connectionId;
  let view: ConnectionView = {
    phase: "loading", current: null,
    data: { revision: 0, sessions: [], rows: [], selected: null, expired: false },
  };
  const listeners = new Set<() => void>();
  let stop: (() => void) | undefined;
  let owner = 0, readId = 0, required = 0, visit = 0;
  let reading = false;
  const retries = new Map<string, "pending" | "accepted">();
  let managing: { key: string } | undefined;

  function emit(next: ConnectionView) {
    view = next;
    for (const listener of listeners) listener();
  }
  function fail() {
    emit({ phase: "failed", current: view.current, data: { ...view.data, rows: [] } });
  }
  function accept(snapshot: ConnectionsSnapshot, refresh: boolean) {
    const { selected, sessions, rows } = snapshot;
    const current = view.current && sessions.some(chat => matches(view.current, chat)) ? view.current : null;
    if (snapshot.expired || (selection ? !selected || typeof selection === "string" || !matches(selected, selection) : !!selected)) {
      visit++;
      managing = undefined;
      locate = undefined;
      emit({ phase: "ready", current, data: { ...snapshot, selected: null, rows: [], expired: true } });
      return;
    }
    const data = selected ? snapshot : { ...snapshot, rows: [] };
    const expanded = locate ?? view.expanded;
    const found = expanded && data.rows.find(row => row.connectionId === expanded);
    let notice = refresh ? "refreshed" : undefined;
    if (expanded && !found) notice = "targetGone";
    const previous = view.data.rows.find(row => row.connectionId === expanded);
    if (!refresh && previous && found && previous.users !== found.users) notice = "retireUpdate";
    if (selected) {
      const valid = new Set(rows.map(row => actionKey(selected, row)));
      for (const [key, phase] of retries) {
        if (phase === "accepted" && key.startsWith(identity(selected) + ":") && !valid.has(key)) retries.delete(key);
      }
    }
    emit({ phase: "ready", current, data, expanded: found ? expanded : undefined,
      locate: found ? locate : undefined, notice });
    locate = undefined;
  }

  async function read(by: "open" | "refresh" | "update") {
    if (!stop) return;
    const ticket = ++readId;
    const revision = required;
    const query = selection;
    reading = true;
    if (by !== "update") emit({ phase: "loading", current: view.current, expanded: view.expanded, data: { ...view.data, rows: [] } });
    else if (!view.checking) emit({ ...view, checking: true });
    try {
      const active = view.current;
      const result = active && query && typeof query !== "string" && !matches(active, query)
        ? await api.listConnections(query, sessionRef(active)) : await api.listConnections(query);
      if (ticket !== readId) return;
      if (!Number.isSafeInteger(result.revision) || result.revision < 0) throw new Error();
      // 首次只从主机回执取当前会话创建时间。返回其他会话的原卡时，不渲染这次中间查询。
      if (typeof query === "string" || locate && direct && initial) {
        const current = result.selected?.sessionId === initial && !result.expired &&
          (typeof query === "string" || query && matches(result.selected, query)) ? sessionRef(result.selected) : null;
        view = { ...view, current };
        if (typeof query === "string") selection = current;
      }
      if (switchTo) {
        selection = switchTo;
        switchTo = null;
        required = Math.max(required, result.revision);
        return read(by);
      }
      if (result.revision < required) {
        if (required > revision) return read(by);
        throw new Error();
      }
      required = result.revision;
      accept(result, by === "refresh");
    } catch {
      if (ticket !== readId) return;
      if (required > revision) return read(by);
      fail();
    } finally {
      if (ticket === readId) reading = false;
    }
  }
  function start(by: "open" | "refresh") {
    if (!stop) {
      const epoch = ++owner;
      try {
        stop = api.onConnectionsChanged(revision => {
          if (epoch !== owner || !Number.isSafeInteger(revision) || revision <= required) return;
          required = revision;
          if (!reading && stop) void read("update");
        });
      } catch { fail(); return; }
    }
    void read(by);
  }

  function actionKey(chat: ConnectionSessionRef, row: ConnectionRow) {
    return identity(chat) + ":" + JSON.stringify([row.connectionId, row.version]);
  }
  function action(row: ConnectionRow) {
    const { selected, rows } = view.data;
    if (!stop || !selected || view.expanded !== row.connectionId || view.phase !== "ready" || view.checking) return;
    const match = rows.find(item => item.connectionId === row.connectionId);
    if (!match || match.version !== row.version) return;
    const target = { ...sessionRef(selected), connectionId: row.connectionId };
    return { row: match, key: actionKey(selected, match), target };
  }
  async function retry(row: ConnectionRow) {
    const command = action(row);
    if (!command || command.row !== row || retries.has(command.key) || !retryable(command.row)) return;
    const { key, target } = command;
    const before = visit;
    retries.set(key, "pending");
    emit({ ...view, error: undefined, notice: undefined });
    let error: string | undefined;
    try {
      const result = await api.retryConnection({ ...target, version: command.row.version });
      if (!result.ok) error = "retryBlocked";
    } catch { error = "retryFailed"; }
    const same = matches(view.data.selected, target) &&
      view.data.rows.some(item => item.connectionId === target.connectionId && item.version === row.version);
    if (error || !same) retries.delete(key);
    else retries.set(key, "accepted");
    if (!stop || !same) return;
    if (before !== visit) { emit({ ...view }); return; }
    if (!reading) await read("update");
    if (before !== visit || !action(row)) return;
    emit({ ...view, error });
  }
  async function configure(row: ConnectionRow, show: ShowConfig) {
    const command = action(row);
    if (!command || command.row !== row || managing) return;
    const { key, target } = command;
    const operation = { key };
    managing = operation;
    emit({ ...view, error: undefined, notice: undefined });
    let root: string | null = null;
    try {
      if (row.source === "project") root = await api.connectionWorkspace?.(target) ?? null;
    } catch { /* 不显示项目路径和主机异常。 */ }
    if (managing !== operation) return;
    managing = undefined;
    if (!action(row)) { emit({ ...view }); return; }
    if (row.name !== "—" && (row.source === "user" || row.source === "project" && root)) {
      if (show(root, row.name)) return;
    }
    emit({ ...view, error: "unavailableConfig" });
  }

  return {
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    snapshot: () => view,
    connect() {
      start("open");
      return () => {
        owner++; visit++; readId++; reading = false;
        const close = stop;
        stop = undefined;
        managing = undefined;
        close?.();
      };
    },
    choose(session: ConnectionSession) {
      if (!view.data.sessions.some(item => matches(item, session))) return;
      visit++;
      locate = undefined;
      managing = undefined;
      selection = sessionRef(session);
      view = { ...view, expanded: undefined, data: { ...view.data, selected: session, expired: false } };
      start("open");
    },
    toggle(id: string) {
      managing = undefined;
      emit({ ...view, expanded: view.expanded === id ? undefined : id, locate: undefined, notice: undefined, error: undefined });
    },
    refresh() { if (view.phase !== "loading" && !view.checking) start("refresh"); },
    busy(row: ConnectionRow) {
      if (!view.data.selected) return false;
      const key = actionKey(view.data.selected, row);
      return retries.has(key) || managing?.key === key;
    },
    go(row: ConnectionRow, ref: PendingRequestRef, open: ConnectionPanelProps["onConnectionRequest"]) {
      const command = action(row);
      if (!command || command.row !== row || !open) return;
      const found = activeRequests(command.row, command.target).find(item => samePendingRequest(item, ref));
      if (found) open(command.target, found);
    },
    retry, configure,
  };
}

export type ConnectionStateStore = ReturnType<typeof createConnectionState>;
