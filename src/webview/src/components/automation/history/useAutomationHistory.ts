import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AutomationRunLocation, AutomationRunView } from "../../../../../shared/automationIpc";
import { api } from "../../../lib/ipc";
import type { AutomationHistoryProps, AutomationJump } from "../contracts";
import { canLocate, checkedLocation, jumpFor, recentRuns, sameDestination } from "./historyModel";

type LinkMode = AutomationJump["mode"];
type RequestMode = LinkMode | "retry";
type Lookup = (run: AutomationRunView, mode?: RequestMode) => void;
export type RecordLocation = AutomationRunLocation | "failed";
interface RunList {
  rows: AutomationRunView[];
  locations: Map<string, RecordLocation>;
  checking?: string;
}
type Source = { item: AutomationHistoryProps["item"]; attempt: number };
type History = (RunList & { source: Source; phase: "ready" }) | { source: Source; phase: "failed" };

/** 只对实际滚入视口的结果发起定位。回执由同一轮汇总缓存，滚出再滚入无需重读。 */
function observe(scroll: HTMLElement, rows: AutomationRunView[], locate: Lookup) {
  const eligible = new Map(rows.filter(canLocate).map((run) => [run.id, run]));
  if (!eligible.size) return;
  const items = Array.from(scroll.querySelectorAll<HTMLElement>("[data-run-id]"));
  function show(element: Element) {
    const id = element.getAttribute("data-run-id")!;
    const run = eligible.get(id);
    if (!run) return;
    eligible.delete(id);
    locate(run);
  }
  if (typeof IntersectionObserver !== "undefined") {
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) if (entry.isIntersecting) {
        observer.unobserve(entry.target);
        show(entry.target);
      }
    }, { root: scroll });
    for (const item of items) if (eligible.has(item.dataset.runId!)) observer.observe(item);
    return () => observer.disconnect();
  }
  function measure() {
    const view = scroll.getBoundingClientRect();
    for (const [index, item] of items.entries()) {
      const box = item.getBoundingClientRect();
      if (view.height ? box.bottom > view.top && box.top < view.bottom : index < 8) show(item);
    }
  }
  measure();
  scroll.addEventListener("scroll", measure);
  window.addEventListener("resize", measure);
  return () => {
    scroll.removeEventListener("scroll", measure);
    window.removeEventListener("resize", measure);
  };
}

export function useAutomationHistory({ item, onNavigate }: AutomationHistoryProps) {
  const scroll = useRef<HTMLDivElement>(null);
  const [attempt, setAttempt] = useState(0);
  const source = useMemo(() => ({ item, attempt }), [item, attempt]);
  const [history, setHistory] = useState<History>();
  const navigate = useRef(onNavigate);
  const request = useRef<Lookup | null>(null);
  useLayoutEffect(() => { navigate.current = onNavigate; }, [onNavigate]);

  // 列表持有唯一的变化订阅。同一任务收到新定义快照时，即便编辑版本未变也应重读。
  useLayoutEffect(() => {
    let current = true;
    let checking: string | undefined;
    const locations = new Map<string, RecordLocation>();
    const pending = new Set<string>();
    const { id } = source.item;
    async function load() {
      try {
        const rows = recentRuns(await api.automationHistory(id));
        if (!current) return;
        const publish = () => {
          if (current) setHistory({ source, phase: "ready", rows, locations: new Map(locations), checking });
        };
        request.current = async (run, mode) => {
          const previous = locations.get(run.id);
          const jump = mode === "chat" || mode === "review";
          if (!current || !rows.includes(run) || pending.has(run.id) || !canLocate(run)) return;
          if (jump && (checking || !previous || previous === "failed" || !navigate.current)) return;
          if (!mode && previous) return;
          pending.add(run.id);
          if (jump) checking = run.id;
          if (mode === "retry") locations.delete(run.id);
          if (mode) publish();
          try {
            const result = checkedLocation(run, await api.locateAutomationRun(id, run.id));
            if (!current) return;
            locations.set(run.id, result);
            if (jump && previous && previous !== "failed") {
              const destination = jumpFor(id, run, previous, result, mode);
              if (destination) navigate.current?.(destination);
              else if (result.kind !== "unavailable" && !sameDestination(previous, result)) {
                locations.set(run.id, { kind: "unavailable", reason: "target" });
              }
            }
          } catch {
            if (current) locations.set(run.id, "failed");
          } finally {
            pending.delete(run.id);
            if (jump) checking = undefined;
            publish();
          }
        };
        publish();
      } catch {
        if (current) setHistory({ source, phase: "failed" });
      }
    }
    void load();
    return () => {
      current = false;
      request.current = null;
    };
  }, [source]);

  const ready = history?.source === source && history.phase === "ready" ? history : undefined;
  const locate = useCallback((run: AutomationRunView, mode: RequestMode) => request.current?.(run, mode), []);
  const rows = ready?.rows;
  useLayoutEffect(() => {
    if (rows && scroll.current && request.current) return observe(scroll.current, rows, request.current);
  }, [rows]);

  return {
    scroll,
    phase: history?.source === source ? history.phase : "loading",
    rows: rows ?? (history?.phase === "ready" && history.source.item.id === item.id &&
      history.source.item.createdAt === item.createdAt ? history.rows : []),
    locations: ready?.locations,
    checking: ready?.checking,
    retry: () => setAttempt((value) => value + 1),
    locate,
  };
}
