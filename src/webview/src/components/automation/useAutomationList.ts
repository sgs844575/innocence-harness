import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { activeAutomationRunId, type AutomationDefinition } from "../../../../shared/automationIpc";
import { api } from "../../lib/ipc";
import type { AutomationRunState } from "../../state/useAutomationRun";
import { compareProgress, listAfterRead, sameVersion } from "./automationListModel";

export type Write = "toggle" | "delete";
type Result = "saving" | "deleting" | "toggleError" | "deleteError";
interface Snapshot {
  rows: AutomationDefinition[];
  phase: "loading" | "ready" | "failed";
  refreshing: Set<string>;
  feedback: Map<string, Result>;
}

function disabledAfterRun(row: AutomationDefinition, run?: AutomationRunState) {
  if (!run || run.status !== "completed" || run.createdAt !== row.createdAt || !row.enabled ||
      run.disabledAt === undefined || !Number.isSafeInteger(run.disabledAt) ||
      run.disabledAt <= run.submittedAt || row.updatedAt !== run.submittedAt) return row;
  return { ...row, enabled: false, updatedAt: run.disabledAt };
}

export function writing(result?: Result) {
  return result === "saving" || result === "deleting";
}

/** 服务端事件只有定义编号。按最后一次完整快照提交，合并等待中的刷新编号。 */
export function useAutomationList() {
  const [state, setState] = useState<Snapshot>(() => ({
    rows: [], phase: "loading", refreshing: new Set(), feedback: new Map(),
  }));
  const latest = useRef(state);
  const sequence = useRef(0);
  const alive = useRef(false);
  const removed = useRef(new Map<string, number>());
  const completed = useRef(new Map<string, AutomationRunState>());

  const update = useCallback((patch: Partial<Snapshot>) => {
    if (!alive.current) return;
    // 错误仅属于当时的定义版本，写入中的锁仍由本次调用的回执释放。
    if (patch.rows && latest.current.feedback.size) {
      const next = new Map(patch.rows.map((row) => [row.id, row]));
      const previous = new Map(latest.current.rows.map((row) => [row.id, row]));
      const feedback = new Map(latest.current.feedback);
      for (const [id, result] of feedback) {
        const item = previous.get(id);
        if (!writing(result) && (!item || !sameVersion(item, next.get(id)))) feedback.delete(id);
      }
      patch.feedback = feedback;
    }
    latest.current = { ...latest.current, ...patch };
    setState(latest.current);
  }, []);

  const refresh = useCallback(async (id?: string) => {
    if (!alive.current) return;
    const start = ++sequence.current;
    const before = latest.current.rows;
    const refreshing = new Set(latest.current.refreshing);
    if (id !== undefined) refreshing.add(id);
    if (latest.current.phase === "failed") update({ phase: "loading", refreshing });
    else update({ refreshing });
    try {
      const result = await api.listAutomations();
      if (start !== sequence.current || !alive.current) return;
      const live = latest.current.rows;
      const snapshot = listAfterRead(result, before, live, refreshing, removed.current);
      const rows = snapshot.map((item) => disabledAfterRun(item, completed.current.get(item.id)));
      const present = new Set(rows.map((item) => item.id));
      for (const item of live) if (!present.has(item.id)) removed.current.set(item.id, item.createdAt);
      update({ phase: "ready", rows, refreshing: new Set() });
    } catch {
      if (start === sequence.current) update({ phase: "failed", refreshing: new Set() });
    }
  }, [update]);

  useLayoutEffect(() => {
    alive.current = true;
    const unsubscribe = api.onAutomationsChanged?.((id) => { void refresh(id); });
    void refresh();
    return () => { alive.current = false; sequence.current++; unsubscribe?.(); };
  }, [refresh]);

  const settled = useCallback((id: string, run: AutomationRunState) => {
    if (!alive.current) return;
    const live = latest.current;
    const item = live.rows.find((row) => row.id === id);
    if ((!item && live.phase === "ready") || (item && item.createdAt !== run.createdAt)) return;
    // 回执可早于首次列表抵达。只把自停应用于提交时看到的那一版，不修改后续开关。
    if (run.disabledAt !== undefined) {
      completed.current.set(id, run);
      if (item) update({ rows: live.rows.map((row) => row === item ? disabledAfterRun(item, run) : row) });
    }
    void refresh(id);
  }, [refresh, update]);

  function allowed(item: AutomationDefinition) {
    const { phase, feedback, rows, refreshing } = latest.current;
    const current = rows.find((row) => row.id === item.id);
    return alive.current && phase === "ready" && !refreshing.has(item.id) && !writing(feedback.get(item.id)) &&
      !!current && sameVersion(item, current) && activeAutomationRunId(item) === activeAutomationRunId(current);
  }

  function saved(item: AutomationDefinition, prior?: AutomationDefinition) {
    const { rows } = latest.current;
    const live = rows.find((row) => row.id === item.id);
    if (!live) {
      if (prior || removed.current.get(item.id) === item.createdAt) return false;
      update({ rows: [item, ...rows] });
      return true;
    }
    if (live.createdAt !== item.createdAt || item.updatedAt < live.updatedAt) return false;
    const result = latest.current.feedback.get(item.id);
    if (result && !writing(result)) feedback(item.id);
    if (item.updatedAt === live.updatedAt && live !== prior && compareProgress(item, live) <= 0) {
      return live.enabled === item.enabled;
    }
    update({ rows: rows.map((row) => row === live ? item : row) });
    return true;
  }

  function feedback(id: string, value?: Result) {
    const next = new Map(latest.current.feedback);
    if (value) next.set(id, value);
    else next.delete(id);
    update({ feedback: next });
  }

  async function mutate(item: AutomationDefinition, action: Write): Promise<"applied" | "superseded" | "failed"> {
    if (!allowed(item)) return "failed";
    const deleting = action === "delete";
    const { id, updatedAt } = item;
    const expectedActiveRunId = activeAutomationRunId(item);
    feedback(id, deleting ? "deleting" : "saving");
    let applied = true;
    try {
      if (deleting) {
        if (await api.deleteAutomation(id, updatedAt, expectedActiveRunId) !== true) throw new Error();
        const current = latest.current.rows.find((row) => row.id === id);
        applied = !current || sameVersion(item, current);
        if (applied) {
          removed.current.set(id, item.createdAt);
          update({ rows: latest.current.rows.filter((row) => row.id !== id) });
        }
      } else {
        const next = await api.updateAutomation({
          op: "setEnabled", id, expectedUpdatedAt: updatedAt, expectedActiveRunId, enabled: !item.enabled,
        });
        if (next?.id !== id || next.createdAt !== item.createdAt || next.updatedAt < updatedAt ||
            next.enabled !== !item.enabled) throw new Error();
        applied = saved(next, item);
      }
      feedback(id);
      return alive.current && applied ? "applied" : "superseded";
    } catch {
      if (!sameVersion(item, latest.current.rows.find((row) => row.id === id))) {
        feedback(id);
        return "superseded";
      }
      feedback(id, deleting ? "deleteError" : "toggleError");
      // 宿主可能先收到新一轮的预留。保留当前快照，重新取得实际在途运行后再允许提交。
      void refresh(id);
      return "failed";
    }
  }

  return { ...state, allowed, refresh, settled, saved, mutate };
}

export type AutomationListState = ReturnType<typeof useAutomationList>;
