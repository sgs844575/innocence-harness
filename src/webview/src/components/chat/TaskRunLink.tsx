import { createContext, useContext, useMemo, type ReactNode } from "react";
import { ArrowUpRight, Bot, CircleCheck, CircleSlash, CircleX, Clock3, LoaderCircle } from "lucide-react";
import { runName, runNumber, runStatus, runSummary } from "../../state/subagentIdentity";
import type { SubagentRun, TaskRowClue } from "../../state/subagentRuns";
import type { ToolRowModel } from "./toolRows";
import "./taskRunLink.css";

interface Link {
  name: string;
  shortId: string;
  summary: string;
  status: SubagentRun["status"];
  phase?: SubagentRun["phase"];
  stopping?: boolean;
}
const TaskRuns = createContext<ReadonlyMap<string, Link | null> | null>(null);

/** 任务行只接触本会话的可展示字段。共享描述或局部编号不能跨会话建立关联。 */
export function TaskRunProvider({ runs, sessionId, children }: {
  runs: readonly SubagentRun[]; sessionId: string | null; children: ReactNode;
}) {
  const value = useMemo(() => {
    const items = new Map<string, Link | null>();
    for (const run of runs) {
      if (run.parentSessionId !== sessionId) continue;
      const link: Link = {
        name: runName(run, () => ""), shortId: runNumber(run), summary: runSummary(run),
        phase: run.phase, status: run.status, stopping: run.stopping,
      };
      for (const id of new Set([...(run.invocationIds ?? []), run.parentInvocationId])) {
        if (id) items.set(id, items.has(id) ? null : link);
      }
    }
    return items;
  }, [sessionId, runs]);
  return <TaskRuns.Provider value={value}>{children}</TaskRuns.Provider>;
}

export function TaskRunLink({ row, t, onOpen }: {
  row: ToolRowModel; t: (key: string) => string; onOpen: (clue: TaskRowClue) => void;
}) {
  const links = useContext(TaskRuns);
  const run = row.invocationId ? links?.get(row.invocationId) : undefined;
  const title = run?.name || t("subagent.agent");
  const summary = run ? run.summary : row.title;
  const state = row.cancelled ? "cancelled" : row.isError ? "failed" : run?.status;
  const live = state === "started" || state === "running";
  const Icon = !state ? Bot : !live ? state === "completed" ? CircleCheck :
    state === "failed" ? CircleX : CircleSlash : run?.phase === "queued" ? Clock3 : LoaderCircle;
  const note = row.cancelled ? t("tool.result.cancelled") : row.isError ? t("tool.status.failed") :
    !run && row.waiting ? t("tool.result.missing") : undefined;
  const status = note ?? (run ? runStatus(run, t) : t("subagent.missing"));
  const label = [title, run?.shortId, summary, status].filter(Boolean).join(" · ");
  return (
    <div className="task-run-link">
      <button type="button" data-testid="task-run-link" data-invocation-id={row.invocationId} title={run ? label : t("tool.task.openPanel")}
        aria-label={label} onClick={() => onOpen(row.invocationId ? { invocationId: row.invocationId } : {})}>
        <Icon aria-hidden size={15} strokeWidth={1.5} data-status={run?.phase === "queued" && live ? "queued" : state}
          className={live && run?.phase !== "queued" ? "task-run-progress" : undefined} />
        <span className="task-run-name">{title}</span>
        {run?.shortId && <span className="task-run-number">{run.shortId}</span>}
        {summary && <span className="task-run-summary">{summary}</span>}
        {note && <span className={state === "failed" ? "tool-note tool-failed" : "tool-note"}>{note}</span>}
        <ArrowUpRight size={14} strokeWidth={1.5} aria-hidden />
      </button>
    </div>
  );
}
