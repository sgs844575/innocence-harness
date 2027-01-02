import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Session } from "../../../shared/ipc";
import type { SearchFilter, SearchHit, SessionSearchApi } from "../../../shared/sessionSearchIpc";

type Phase = "idle" | "preparing" | "searching" | "ready" | "loadingMore" | "error" | "verifying";
interface Results {
  query: string;
  filter: SearchFilter;
  phase: Phase;
  hits: SearchHit[];
  selected: number;
  partial: boolean;
  stale: boolean;
}
export interface SearchController extends Results {
  hasMore: boolean;
  setQuery(value: string): void;
  setFilter(value: SearchFilter): void;
  selectIndex(index: number): void;
  choose(index: number): void;
  retry(): void;
  more(): void;
}
export interface SearchMatchNavigation {
  hit: SearchHit;
  index: number;
  total: number;
  hasMore: boolean;
  busy: boolean;
  previous(): void;
  next(): void;
  back(): void;
  end(): void;
}
interface Model extends Results {
  open: boolean;
  cursor?: string;
  current?: SearchHit;
}
interface Options {
  client?: SessionSearchApi;
  sessions: Session[];
  archived: Readonly<Record<string, boolean>>;
  activeId: string | null;
  onSelect(id: string): void;
  /** 未保存的编辑器先确认离开，确认后才重新读取定位目标。 */
  guardedOpen?: (create: () => Promise<() => void>, failed: () => void) => void;
  selectAfterGuard?(id: string): void;
}

const initial: Model = {
  open: false, query: "", filter: "all", hits: [], phase: "idle", selected: 0, partial: false, stale: false,
};

function visible(session: Session, archived: Options["archived"]) {
  return !session.aux && !archived[session.id];
}

/** 弹窗与原文共用同一批结果。每次换词、关闭或重读都会撤销旧请求的展示资格。 */
export function useSessionSearch(options: Options) {
  const latest = useRef(options);
  latest.current = options;
  const [model, setModel] = useState(initial);
  const state = useRef(model);
  const serial = useRef(0);
  const dirty = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const update = useCallback((patch: Partial<Model>) => {
    state.current = { ...state.current, ...patch };
    setModel(state.current);
  }, []);
  const cancel = useCallback(() => {
    serial.current++;
    clearTimeout(timer.current);
    if (state.current.query.trim()) void latest.current.client?.cancelSessionSearch().catch(() => undefined);
  }, []);
  useEffect(() => cancel, [cancel]);
  const end = useCallback(() => {
    cancel();
    dirty.current = false;
    state.current = initial;
    setModel(initial);
  }, [cancel]);
  const show = useCallback(() => {
    if (!state.current.open) {
      serial.current++;
      update({ open: true, current: undefined, phase: state.current.query.trim() ? "ready" : "idle" });
    }
  }, [update]);

  async function fetchPage(append: boolean, advance = false) {
    const { query, filter, cursor, hits, phase } = state.current;
    if (!query.trim() || (append && (!cursor || phase !== "ready"))) return;
    const id = ++serial.current;
    update({ phase: append ? "loadingMore" : "searching" });
    try {
      const page = await latest.current.client!.searchSessions({ query: query.trim(), filter, cursor: append ? cursor : undefined });
      if (serial.current !== id) return;
      if (page.failed) {
        update({ open: true, current: undefined, phase: "error", stale: false, cursor: undefined });
        return;
      }
      if (page.stale) {
        // 检索期间资料改变时自动重读一次。持续变化交给用户重试，避免后台反复扫库。
        if (append || !state.current.stale) restart(query, filter, true);
        else update({ phase: "error", stale: false, cursor: undefined });
        return;
      }
      const merged = append ? [...hits, ...page.hits] : page.hits;
      update({
        hits: merged, phase: "ready", cursor: page.cursor,
        partial: page.partial || append && state.current.partial,
        stale: state.current.stale,
        selected: Math.min(state.current.selected, Math.max(0, merged.length - 1)),
      });
      if (advance && page.hits.length) choose(hits.length);
    } catch {
      if (serial.current === id) update({
        open: true, current: undefined, cursor: undefined,
        phase: append ? "ready" : "error", partial: append,
      });
    }
  }

  function restart(query: string, filter: SearchFilter, stale = false) {
    cancel();
    dirty.current = false;
    const active = !!query.trim();
    update({ ...initial, open: true, current: undefined, cursor: undefined, query, filter, stale, phase: active ? "preparing" : "idle" });
    if (active) timer.current = setTimeout(() => void fetchPage(false), 160);
  }

  function choose(index: number) {
    const { hits, phase, query, filter } = state.current;
    const hit = hits[index];
    if (!hit || phase !== "ready") return;
    const id = ++serial.current;
    const { guardedOpen } = latest.current;
    const valid = () => serial.current === id;
    const available = () => latest.current.sessions.some((s) => s.id === hit.sessionId && visible(s, latest.current.archived));
    const verify = async () => {
      const checked = await latest.current.client!.verifySearchHit(query.trim(), hit);
      if (!valid() || !checked || checked.key !== hit.key || checked.sessionId !== hit.sessionId || !available()) {
        throw new Error("Search result expired");
      }
      return () => {
        if (!valid()) return;
        if (!available()) { restart(query, filter, true); return; }
        update({ phase: "ready", open: false, current: checked, selected: index });
        const select = guardedOpen ? latest.current.selectAfterGuard : latest.current.onSelect;
        select?.(checked.sessionId);
      };
    };
    const failed = () => { if (valid()) restart(query, filter, true); };
    update({ selected: index, phase: guardedOpen ? "ready" : "verifying", ...(guardedOpen && { open: false }) });
    if (guardedOpen) guardedOpen(verify, failed);
    else void verify().then((enter) => enter(), failed);
  }

  const sessions = useMemo(() => options.sessions.filter((row) => visible(row, options.archived)), [options.sessions, options.archived]);
  const { current, cursor, hits, selected } = model;
  const located = current && options.activeId === current.sessionId && sessions.some((row) => row.id === current.sessionId);
  useEffect(() => {
    if (current && !located) end();
  }, [current, located, end]);
  // 会话新增、删除、归档或改名后重查。流式正文更新由宿主在定位前核实。
  const previous = useRef(sessions);
  useEffect(() => {
    const last = previous.current;
    previous.current = sessions;
    const m = state.current;
    if (!m.query.trim()) return;
    if (m.open && dirty.current) { restart(m.query, m.filter, true); return; }
    if (last === sessions) return;
    const titles = new Map(sessions.map((row) => [row.id, row.title]));
    if (last.length !== sessions.length || last.some((row) => titles.get(row.id) !== row.title)) {
      if (m.open) restart(m.query, m.filter, true);
      else dirty.current = true;
    }
  }, [sessions, model.open]);

  const controller: SearchController = {
    ...model, hasMore: !!cursor, choose,
    setQuery: (value) => restart(value, value.trim() ? state.current.filter : "all"),
    setFilter: (value) => restart(state.current.query, value),
    selectIndex: (index) => update({ selected: index }),
    more: () => void fetchPage(true),
    retry: () => restart(state.current.query, state.current.filter),
  };
  const match: SearchMatchNavigation | undefined = !model.open && located && current ? {
    hit: current, index: selected, total: hits.length, hasMore: !!cursor, busy: model.phase !== "ready",
    previous: () => choose(selected - 1),
    next: () => selected + 1 < hits.length ? choose(selected + 1) : void fetchPage(true, true),
    back: show,
    end,
  } : undefined;
  return { open: model.open, show, close: end, sessions, controller: options.client ? controller : undefined, match };
}
