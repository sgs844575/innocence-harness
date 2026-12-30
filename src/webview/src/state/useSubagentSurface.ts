import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { projectName } from "./useSessions";
import { api, hasBridge } from "../lib/ipc";
import { dockTabTitle, type DockTabInstance } from "./dockTabs";
import { liveSidebarRows, runName, runSummary, type SubagentSource } from "./subagentIdentity";
import { groupRunsByLiveness, runForTaskRow, runKey, type SubagentRun, type TaskRowClue } from "./subagentRuns";
import { useRunControls } from "./useRunControls";
import { useSubagentRuns } from "./useSubagentRuns";

interface Options {
  t: (key: string) => string;
  activeId: string | null;
  parents: readonly { id: string; title: string; workspaceRoot?: string }[];
  archived: Readonly<Record<string, boolean>>;
  loading: boolean;
  unavailable: boolean;
  tabs: readonly DockTabInstance[];
  current: string | null;
  visible: boolean;
  autoOpen: boolean;
  show: () => void;
  close: () => void;
  activate: (tabId: string) => void;
}

interface Page {
  owner: string;
  aux?: string;
  child?: string;
  clue?: TaskRowClue;
  archive?: boolean;
  origin?: HTMLElement;
  focusRequest?: number;
}

type ReadStatus = "loading" | "ready" | "error";

/** 归档回放只采纳当前请求所指向的父会话，不用切换前的列表补新页。 */
function useRunHistory(owner: string | null, hydrate: ReturnType<typeof useSubagentRuns>["hydrate"]) {
  const [revision, reload] = useState(0);
  const [read, setRead] = useState<{ owner: string; revision: number; status: ReadStatus }>();
  const retry = useCallback(() => reload(value => value + 1), []);
  const enabled = owner && hasBridge() && typeof api.listSubagentHistory === "function";
  useEffect(() => {
    if (!owner || !enabled) return;
    let active = true;
    void api.listSubagentHistory(owner).then(entries => {
      if (!active) return;
      hydrate(entries.filter(({ event }) => event.parentSessionId === owner));
      setRead({ owner, revision, status: "ready" });
    }).catch(() => {
      if (active) setRead({ owner, revision, status: "error" });
    });
    return () => { active = false; };
  }, [owner, enabled, revision, hydrate]);
  const status: ReadStatus = !enabled ? "ready" :
    read?.owner === owner && read.revision === revision ? read.status : "loading";
  return { status, retry };
}

function forParent(runs: readonly SubagentRun[], id?: string | null) {
  return runs.filter(run => run.parentSessionId === id).sort((a, b) => a.startedAt - b.startedAt);
}

export function useSubagentSurface(opts: Options) {
  const { t, activeId, parents, tabs, current, visible, show, autoOpen, archived } = opts;
  const [page, setPage] = useState<Page>();
  const focusRequest = useRef(0);
  const { store, hydrate } = useSubagentRuns(event => {
    if (!autoOpen || event.parentSessionId !== activeId || (visible && current === "subagents")) return;
    setPage(undefined);
    show();
  });
  const projection = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const controls = useRunControls(projection);
  const { runs, stop } = controls;
  const panel = tabs.find(tab => tab.kind === "aux" && tab.id === current);
  const parent = parents.find(entry => entry.id === activeId);
  const activeParent = parent && !archived[parent.id] ? parent : undefined;
  const ownerGone = !!page && !page.aux && !parents.some(s => s.id === page.owner && !archived[s.id]);
  // 固定入口角标与下一次打开的范围同源。切换辅助实例时不沿用上一会话的详情。
  const selected = current === "subagents" && page && (page.aux || page.owner === activeId || ownerGone) ? page : undefined;
  const selection: Page | undefined = panel?.sessionId ? { owner: panel.sessionId, aux: panel.id } : selected;
  const auxiliary = selection?.aux;
  const aux = auxiliary && tabs.find(tab => tab.kind === "aux" && tab.id === auxiliary && tab.sessionId === selection?.owner);
  const owner = selection?.owner ?? activeId;
  const gone = !!owner && (auxiliary ? !aux : (!!selected && ownerGone) || !activeParent || opts.unavailable);
  const mainHistory = useRunHistory(activeParent?.id ?? null, hydrate);
  const auxHistory = useRunHistory((panel ?? (aux || undefined))?.sessionId ?? null, hydrate);
  const history = auxiliary ? auxHistory : mainHistory;

  // 手动切换会话要撤销之前的选择。切到子项时父会话与选择在同一更新中提交。
  useEffect(() => {
    if (page && !selected && !panel) setPage(undefined);
  }, [page, selected, panel]);

  const sidebar = useMemo(() => liveSidebarRows(runs, t), [runs, t]);
  const activeRuns = useMemo(() => forParent(runs, activeParent?.id), [runs, activeParent?.id]);
  const waiting = !auxiliary && opts.loading;
  const dockRuns = useMemo(() => {
    if (!owner || gone || waiting) return [];
    return forParent(runs, owner);
  }, [runs, owner, gone, waiting]);
  const fromTask = selection?.clue;
  const match = fromTask ? runForTaskRow(runs, owner, fromTask) : undefined;
  const requested = fromTask ? match?.childId : selection?.child;
  const selectedId = dockRuns.some(run => run.childId === requested) ? requested! : null;
  const unlinked = !!(fromTask || requested) && !selectedId && history.status === "ready" && !waiting && !gone;
  const selectedKey = visible && current === "subagents" && owner && selectedId ? runKey(owner, selectedId) : null;
  const selectedVersion = useSyncExternalStore(
    useCallback(listener => store.subscribeRun(selectedKey, listener), [store, selectedKey]),
    useCallback(() => selectedKey ? store.getRunVersion(selectedKey) : 0, [store, selectedKey]),
  );
  const projectedSelected = selectedKey ? projection[selectedKey] : undefined;
  const selectedControl = selectedKey ? controls.read(selectedKey) : undefined;
  const selectedStopping = selectedControl?.stopping;
  const selectedCancelFailed = selectedControl?.cancelFailed;
  const selectedRun = useMemo(() => {
    if (!projectedSelected) return undefined;
    // 自身版本变化时更换详情对象以触发现有布局副作用；无关后台结构变化不重算此引用。
    return {
      ...projectedSelected,
      ...(selectedStopping !== undefined && { stopping: selectedStopping }),
      ...(selectedCancelFailed !== undefined && { cancelFailed: selectedCancelFailed }),
    };
  }, [projectedSelected, selectedVersion, selectedStopping, selectedCancelFailed]);
  const liveDockRuns = useMemo(() => selectedKey ? dockRuns.map(run =>
    runKey(run.parentSessionId, run.childId) === selectedKey ? selectedRun! : run) : dockRuns,
  [dockRuns, selectedKey, selectedRun, selectedVersion]);

  const openChild = (parentSessionId: string, childId: string) => {
    setPage({ owner: parentSessionId, child: childId, focusRequest: ++focusRequest.current });
    show();
  };
  const task = (sessionId: string, clue: TaskRowClue, auxId?: string) => {
    if (auxId && !tabs.some(tab => tab.kind === "aux" && tab.id === auxId && tab.sessionId === sessionId)) return;
    if (!auxId && activeId !== sessionId) return;
    setPage({
      owner: sessionId, aux: auxId, focusRequest: ++focusRequest.current, clue: { invocationId: clue.invocationId },
      ...(auxId && document.activeElement instanceof HTMLElement && { origin: document.activeElement }),
    });
    show();
  };
  const overview = (childId?: string, archive = false) => {
    setPage(activeId ? { owner: activeId, child: childId, archive, focusRequest: ++focusRequest.current } : undefined);
    show();
  };
  const openTab = () => {
    const side = panel ?? (current === "subagents" ? aux : undefined);
    if (!side || !side.sessionId) return overview();
    setPage({ owner: side.sessionId, aux: side.id, origin: selection?.origin });
    show();
  };
  const select = (child: string | null) => {
    if (!owner || gone) return;
    setPage({ owner, aux: auxiliary, child: child ?? undefined, archive: selection?.archive, origin: selection?.origin });
  };
  const changeArchive = (archive: boolean) => {
    if (owner && !gone) setPage({ owner, aux: auxiliary, archive });
  };
  const source: SubagentSource | undefined = !owner ? undefined : {
    sessionId: owner, focusRequest: selection?.focusRequest,
    ...(!gone && !auxiliary && activeParent?.workspaceRoot && { projectTitle: projectName(activeParent.workspaceRoot) }),
    title: gone ? "" : aux ? dockTabTitle(t, aux, tabs) : activeParent?.title ?? "",
    state: gone ? "gone" : waiting ? "loading" : history.status,
    unlinked, onRetry: history.retry,
    onReturn: () => { setPage(undefined); opts.close(); },
    ...(aux && {
      auxiliary: true, returnToAux: !!fromTask,
      onMain: activeParent ? () => overview() : undefined,
      onReturnAux: () => {
        setPage(undefined);
        opts.activate(aux.id);
        const trigger = selection?.origin;
        requestAnimationFrame(() => {
          if (trigger?.isConnected && !trigger.closest(".hidden, [inert]")) trigger.focus();
        });
      },
    }),
  };
  const cancelIn = (scope: SubagentRun[]) => (childId: string) => {
    const run = scope.find(r => r.childId === childId);
    if (run) void stop(run);
  };
  const runGroups = useMemo(() => groupRunsByLiveness(activeRuns), [activeRuns]);
  const runsDetail = useMemo(() => {
    const row = (run: SubagentRun) => ({
      childId: run.childId, parentSessionId: run.parentSessionId, parentInvocationId: run.parentInvocationId,
      parentTitle: activeParent?.title, title: runName(run, t), shortId: run.shortId, summary: runSummary(run),
      status: run.status, phase: run.phase, startedAt: run.startedAt, endedAt: run.endedAt,
      resumed: run.resumed, canCancel: run.canCancel, stopping: run.stopping, cancelFailed: run.cancelFailed,
    });
    return { sessionId: activeParent?.id, running: runGroups.running.map(row), finished: runGroups.completed.map(row) };
  }, [runGroups, t, activeParent?.title, activeParent?.id]);
  return {
    activeRuns, dockRuns: liveDockRuns, runsDetail, runGroups, selectedId, source, sidebar, openChild, task, overview, openTab,
    selected: visible && current === "subagents" && owner && selectedId ? { parentSessionId: owner, childId: selectedId } : null,
    archive: !!selection?.archive, select, changeArchive, cancelDock: cancelIn(liveDockRuns), cancelMain: cancelIn(activeRuns),
    auxRuns: (sessionId: string) => forParent(runs, sessionId),
  };
}
