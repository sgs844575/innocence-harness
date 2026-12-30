import type {
  HookHistoryApi, HookHistoryRef, HookHistoryRow, HookHistorySession, HookHistorySnapshot,
} from "../../../../../shared/hookHistoryIpc";

type Selection = HookHistoryRef | string | null;
interface Confirmation {
  session: HookHistorySession;
  tokens: string[];
  busy: boolean;
  failed: boolean;
}
export interface HistoryView {
  phase: "loading" | "ready" | "failed";
  data: HookHistorySnapshot;
  checking?: boolean;
  confirm?: Confirmation;
  notice?: { key: string; n?: number };
}

export const refOf = ({ sessionId, createdAt }: HookHistoryRef): HookHistoryRef => ({ sessionId, createdAt });
export const identity = (session: HookHistoryRef) => JSON.stringify([session.sessionId, session.createdAt]);
export const sameSession = (a: HookHistoryRef | null, b: HookHistoryRef | null) =>
  a?.sessionId === b?.sessionId && a?.createdAt === b?.createdAt;

export function finishedTokens(rows: HookHistoryRow[]) {
  return rows.flatMap(row => row.status !== "run" && row.clearToken ? [row.clearToken] : []);
}

function changeNote(before: HookHistorySnapshot, next: HookHistorySnapshot) {
  if (!next.selected || !sameSession(before.selected, next.selected)) return;
  const byId = new Map(before.rows.map(row => [row.id, row]));
  for (const row of next.rows) {
    const old = byId.get(row.id);
    if (old?.feedback === "pending" && row.feedback === "append") return { key: "feedbackChanged" };
    if (old && old.status !== row.status) return { key: "updated" };
  }
}

/** 请求序号隔离切换和迟到响应，主机修订号隔离新旧快照。清除期间仍接收会话失效。 */
export function createHistoryState(api: HookHistoryApi, initial: string | null) {
  let selection: Selection = initial;
  let current: HookHistoryRef | null = null;
  let state: HistoryView = {
    phase: "loading", data: { revision: 0, selected: null, sessions: [], rows: [], expired: false },
  };
  const watchers = new Set<() => void>();
  let connection = 0;
  let stop: (() => void) | undefined;
  let required = 0;
  let request = 0;
  let writing = 0;
  let reading = false;

  // 当前会话即使无记录也应保留在选项中。仅首读验证过的完整身份可作为附加参数。
  function includeCurrent(target: Selection): [HookHistoryRef] | [] {
    return current && target && typeof target !== "string" && !sameSession(target, current) ? [refOf(current)] : [];
  }

  function publish(next: HistoryView) {
    state = next;
    for (const listener of watchers) listener();
  }

  function failed() {
    writing++;
    publish({ phase: "failed", data: { ...state.data, rows: [] } });
  }

  function accept(snapshot: HookHistorySnapshot, refresh = false) {
    const { selected, expired } = snapshot;
    const valid = selection === null ? !selected :
      !!selected && (typeof selection === "string" ? selected.sessionId === selection : sameSession(selection, selected));
    required = snapshot.revision;
    if (current && !snapshot.sessions.some(session => sameSession(session, current))) current = null;
    if (!valid || expired) {
      writing++;
      if (typeof selection === "string") selection = null;
      publish({ phase: "ready", data: { ...snapshot, selected: null, rows: [], expired: true } });
      return;
    }
    if (selected) {
      if (typeof selection === "string") current = refOf(selected);
      selection = refOf(selected);
    }
    const data = { ...snapshot, rows: selected ? snapshot.rows : [] };
    let confirm = state.confirm;
    let notice = refresh ? { key: "refreshed" } : changeNote(state.data, data);
    if (confirm && !confirm.busy && !finishedTokens(data.rows).some(token => confirm?.tokens.includes(token))) {
      confirm = undefined;
      notice = { key: "stale" };
    }
    publish({ phase: "ready", data, confirm, notice });
  }

  async function read(reason: "read" | "refresh" | "notify") {
    if (!stop) return;
    const ticket = ++request;
    const version = required;
    const target = selection;
    reading = true;
    if (reason !== "notify") publish({ phase: "loading", data: { ...state.data, rows: [] } });
    else if (!state.checking) publish({ ...state, checking: true });
    try {
      const result = await api.readHookHistory(target, ...includeCurrent(target));
      if (request !== ticket) return;
      if (!Number.isSafeInteger(result.revision) || result.revision < 0) throw new Error();
      if (result.revision < required) {
        // 首读只取得原会话身份，重读时禁止用同号替代会话接续。
        if (typeof target === "string") {
          current = result.selected?.sessionId === target && !result.expired ? refOf(result.selected) : null;
          selection = current;
        }
        if (required > version) return read(reason);
        failed();
        return;
      }
      accept(result, reason === "refresh");
    } catch {
      if (request === ticket) failed();
    } finally {
      if (request === ticket) reading = false;
    }
  }

  function start(reason: "read" | "refresh") {
    if (!stop) {
      const owner = ++connection;
      try {
        stop = api.onHookHistoryChanged(revision => {
          if (connection !== owner || !Number.isSafeInteger(revision) || revision <= required) return;
          required = revision;
          if (!stop || reading) return;
          void read("notify");
        });
      } catch { failed(); return; }
    }
    void read(reason);
  }

  async function clear() {
    const { confirm, data } = state;
    if (!confirm || confirm.busy || state.checking || state.phase !== "ready" || !sameSession(data.selected, confirm.session)) return;
    const tokens = confirm.tokens;
    const count = finishedTokens(data.rows).filter(token => tokens.includes(token)).length;
    if (!count) return;
    const ticket = ++writing;
    publish({ ...state, confirm: { ...confirm, busy: true, failed: false } });
    try {
      const result = await api.clearHookHistory({ ...refOf(confirm.session), tokens: [...tokens] },
        ...includeCurrent(confirm.session));
      if (ticket !== writing) return;
      if (Number.isSafeInteger(result.revision) && result.revision >= required) {
        request++;
        reading = false;
        accept(result);
      } else if (state.data.revision < required) {
        await read("notify");
      }
      if (ticket !== writing) return;
      if (state.data.revision < required || finishedTokens(state.data.rows).some(token => tokens.includes(token)))
        throw new Error();
      const removed = result.cleared ?? count;
      publish({ ...state, confirm: undefined, notice: { key: removed === 1 ? "clearedOne" : "cleared", n: removed } });
    } catch {
      if (ticket !== writing) return;
      if (finishedTokens(state.data.rows).some(token => tokens.includes(token))) {
        publish({ ...state, confirm: { ...confirm, busy: false, failed: true } });
      } else {
        publish({ ...state, confirm: undefined, notice: { key: "stale" } });
      }
    }
  }

  return {
    subscribe(watch: () => void) { watchers.add(watch); return () => { watchers.delete(watch); }; },
    snapshot: () => state,
    isCurrent: (session: HookHistorySession) => sameSession(current, session),
    connect() {
      start("read");
      return () => {
        connection++;
        request++;
        writing++;
        reading = false;
        const close = stop;
        stop = undefined;
        close?.();
        state = { ...state, confirm: undefined };
      };
    },
    choose(session: HookHistorySession) {
      if (!state.data.sessions.some(s => sameSession(s, session))) return;
      writing++;
      selection = refOf(session);
      state = { ...state, data: { ...state.data, selected: session, expired: false }, confirm: undefined };
      start("read");
    },
    refresh() {
      if (!state.confirm && state.phase !== "loading") start("refresh");
    },
    ask() {
      const { data } = state;
      if (!data.selected || state.phase !== "ready" || state.checking || state.confirm) return;
      const tokens = finishedTokens(data.rows);
      if (tokens.length) publish({ ...state, notice: undefined, confirm: { session: data.selected, tokens, busy: false, failed: false } });
    },
    cancel() {
      if (state.confirm && !state.confirm.busy) publish({ ...state, confirm: undefined });
    },
    clear,
  };
}

export type HistoryState = ReturnType<typeof createHistoryState>;
