import { ChevronRight, FileText, Folder, LoaderCircle, RefreshCw, TriangleAlert } from "lucide-react";
import { useId, useLayoutEffect, useReducer, useRef, useState } from "react";
import type { TaskIpcApi } from "../../../../../shared/taskIpc";
import { ChangeCounts } from "../../ChangeCounts";
import type { AutomationTaskReviewProps, AutomationTranslate } from "../contracts";
import { readTaskReview, type ReviewFile, type TaskReviewResult } from "./taskReviewModel";
import "./automationHistory.css";

type ReviewBridge = Pick<TaskIpcApi, "getTask" | "changes" | "onTaskEvent">;
const icon = { size: 15, strokeWidth: 1.5, "aria-hidden": true } as const;

function useTaskChanges({ sessionId, taskId, routeId }: AutomationTaskReviewProps["location"]) {
  const [result, setResult] = useState<TaskReviewResult | { phase: "loading" }>({ phase: "loading" });
  const [attempt, reload] = useReducer((value: number) => value + 1, 0);

  useLayoutEffect(() => {
    let current = true;
    let unsubscribe: (() => void) | undefined;
    setResult({ phase: "loading" });
    try {
      // 预加载将任务能力与普通会话 API 分开暴露。仅使用任务身份、差异和变更订阅。
      const bridge = (window as Window & { innocencecodeTask?: ReviewBridge }).innocencecodeTask;
      if (!bridge) throw new Error();
      unsubscribe = bridge.onTaskEvent?.((event) => {
        if (current && event.taskId === taskId) {
          current = false;
          reload();
        }
      });
      const location = { kind: "task" as const, sessionId, taskId, routeId };
      void readTaskReview(bridge, location, () => current).then((response) => {
        if (response && current) setResult(response);
      });
    } catch {
      setResult({ phase: "failed" });
    }
    return () => {
      current = false;
      unsubscribe?.();
    };
  }, [sessionId, taskId, routeId, attempt]);

  return { result, reload };
}

function Lines({ text, added }: { text: string; added?: boolean }) {
  if (!text) return null;
  const prefix = added ? "+ " : "− ";
  const lines = text.replace(/\r?\n$/, "").replace(/\r?\n/g, "\n" + prefix);
  return <code className={added ? "diff-line-add" : "diff-line-del"}>{prefix}{lines}</code>;
}

const reasons = { binary: "binary", large: "large", empty: "blank", "no-text": "noText" } as const;
function TaskFile({ file, first, t }: { file: ReviewFile; first: boolean; t: AutomationTranslate }) {
  const [open, setOpen] = useState(first);
  const detail = useId();
  return (
    <li className="min-w-0">
      <button type="button" className="automation-task-file" aria-label={file.path} title={file.path}
        onClick={() => setOpen(!open)} aria-controls={detail} aria-expanded={open}>
        <ChevronRight {...icon} size={14} className={open ? "rotate-90" : undefined} />
        <FileText {...icon} />
        <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
        {file.hunks.length > 0 && <ChangeCounts t={t} additions={file.additions} deletions={file.deletions}
          className="automation-task-counts" />}
      </button>
      <div id={detail} hidden={!open}>
        {open && (
          <div className="flex min-w-0 flex-col gap-2 pt-2">
            {file.path.length > 22 && <code className="font-mono [overflow-wrap:anywhere]">{file.path}</code>}
            {file.conflict && <p className="automation-history-warning">{t("automation.history.conflict")}</p>}
            {file.hunks.length > 0 ? (
              <div role="region" tabIndex={0} aria-label={file.path} className="automation-task-diff scrollbar-thin">
                {file.hunks.map((hunk, index) => (
                  <div key={index}>
                    <Lines text={hunk.before} />
                    <Lines text={hunk.after} added />
                  </div>
                ))}
              </div>
            ) : <p className="automation-history-hint">{t("automation.history." + (file.reason ? reasons[file.reason] : "noEvidence"))}</p>}
          </div>
        )}
      </div>
    </li>
  );
}

export function AutomationTaskReview({ t, location }: AutomationTaskReviewProps) {
  const { result, reload } = useTaskChanges(location);
  const loading = result.phase === "loading";
  const panel = useRef<HTMLElement>(null);
  const focus = () => panel.current?.focus({ preventScroll: true });
  const retry = () => { focus(); reload(); };
  useLayoutEffect(() => { focus(); }, [location.taskId, location.routeId]);
  return (
    <section ref={panel} tabIndex={-1} className="automation-task-review scrollbar-thin" aria-label={t("automation.history.task")}>
      <div className="flex items-center justify-between gap-2">
        <h2>{t("automation.history.taskScope")}</h2>
        <button type="button" onClick={retry} disabled={loading} className="automation-task-refresh"
          aria-label={t("automation.history.refresh")} title={t("automation.history.refresh")}>
          <RefreshCw {...icon} />
        </button>
      </div>
      <p className="automation-history-hint">{t("automation.history.taskHint")}</p>
      <div className="automation-task-scope">
        <Folder {...icon} />
        <span>{t("automation.history.taskRoute")}</span>
        <code className="min-w-0 truncate font-mono" title={location.taskId + " / " + location.routeId}>
          {location.taskId} / {location.routeId}
        </code>
      </div>
      {result.phase === "ready" ? (
        <>
          {result.partial && <p role="status" className="automation-history-warning">
            {t("automation.history.taskPartial")}
          </p>}
          {result.files.length ? (
            <ul className="flex min-w-0 flex-col gap-3">
              {result.files.map((file, index) => <TaskFile key={file.path} file={file} first={index === 0} t={t} />)}
            </ul>
          ) : !result.partial && <p role="status">{t("automation.history.taskEmpty")}</p>}
        </>
      ) : loading ? (
        <p className="flex items-center gap-2" role="status">
          <LoaderCircle {...icon} className="animate-spin" />
          {t("automation.history.taskLoading")}
        </p>
      ) : (
        <>
          <div className="automation-history-warning flex items-start gap-2" role="alert">
            <TriangleAlert {...icon} className="mt-0.5" />
            <p>{t(result.phase === "stale" ? "automation.history.taskStale" : "automation.history.taskFailed")}</p>
          </div>
          <button type="button" className="automation-history-secondary self-start" onClick={retry}>
            {t("automation.history.retry")}
          </button>
        </>
      )}
    </section>
  );
}
