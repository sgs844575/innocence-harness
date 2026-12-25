import { useEffect, useMemo, useState } from "react";
import { Bot, CheckCircle2, ChevronRight, Circle, Square, XCircle } from "lucide-react";
import type { ReviewFileEntry, SubagentStatus } from "../../../../shared/ipc";
import { relativeTime } from "../../lib/time";
import { formatRunDuration } from "../../state/subagentRuns";
import { recentChangedFiles, type CapsuleKind } from "../../state/capsuleRow";
import { ChangeCounts } from "../ChangeCounts";
import { TodoList } from "../TodoList";
import type { TodoItem } from "../chat/toolRows";
import type { CapsulePopPosition } from "./useCapsulePop";
import type { PrimaryDockTab } from "./CapsuleRow";

export interface CapsuleRunRow {
  childId: string;
  title: string;
  status: SubagentStatus;
  startedAt: number;
  endedAt?: number;
}

export interface CapsuleRunsDetail {
  running: CapsuleRunRow[];
  finished: CapsuleRunRow[];
}

export interface CapsulePopsProps {
  t: (key: string) => string;
  runsDetail: CapsuleRunsDetail;
  filesDetail?: readonly ReviewFileEntry[];
  todosDetail?: readonly TodoItem[];
  openKind: CapsuleKind | null;
  position: CapsulePopPosition;
  onOpenDockTab: (tab: PrimaryDockTab, opts?: { archive?: boolean; runId?: string }) => void;
  onCancelRun?: (childId: string) => void;
  setPopRef: (kind: CapsuleKind, element: HTMLDivElement | null) => void;
  popId: (kind: CapsuleKind) => string;
}

/** 智能体人脸块；回合结束时带绿色对勾角标。 */
export function RunFace({ finished = false, className = "" }: { finished?: boolean; className?: string }): React.JSX.Element {
  return (
    <span
      aria-hidden
      className={`relative grid size-(--icon-size-sm) shrink-0 place-items-center rounded-(--radius-control-sm) bg-(--color-tool-err) ${className}`.trim()}
    >
      <svg viewBox="0 0 16 16" className="size-(--icon-size-2xs) fill-(--color-inverse)">
        <circle cx="5.5" cy="7" r="1.25" />
        <circle cx="10.5" cy="7" r="1.25" />
      </svg>
      {finished && (
        <span className="absolute -bottom-1 -left-1 grid size-(--space-2) place-items-center rounded-full bg-(--color-tool-ok) text-(--color-raised)">
          <CheckCircle2 size={8} strokeWidth={1.5} />
        </span>
      )}
    </span>
  );
}

function PopShell({
  kind,
  open,
  position,
  label,
  popId,
  setPopRef,
  children,
}: {
  kind: CapsuleKind;
  open: boolean;
  position: CapsulePopPosition;
  label: string;
  popId: (kind: CapsuleKind) => string;
  setPopRef: CapsulePopsProps["setPopRef"];
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <div
      ref={(element) => setPopRef(kind, element)}
      id={popId(kind)}
      role="dialog"
      aria-label={label}
      hidden={!open}
      data-capsule-pop={kind}
      data-testid={`capsule-pop-${kind}`}
      data-state={open ? "open" : "closed"}
      className="dropdown-in fixed z-[44] w-(--layout-capsule-pop-width) max-h-[60dvh] overflow-y-auto rounded-(--radius-pop) border border-(--color-capsule-border) bg-(--color-raised) p-2 text-(length:--font-size-body) leading-(--layout-capsule-line-height) shadow-(--shadow-status-pop)"
      style={{
        left: position.left,
        top: position.top,
        maxWidth: "calc(100vw - var(--layout-capsule-pop-edge) * 2)",
      }}
    >
      {children}
    </div>
  );
}

function FileChangesPop({
  t,
  filesDetail,
  onOpenDockTab,
}: Pick<CapsulePopsProps, "t" | "filesDetail" | "onOpenDockTab">): React.JSX.Element {
  const files = useMemo(() => recentChangedFiles(filesDetail ?? [], 5), [filesDetail]);
  return (
    <div>
      <div className="flex min-h-8 items-center justify-between gap-1 px-2 py-1">
        <span className="min-w-0 truncate text-(length:--font-size-meta) leading-(--layout-capsule-secondary-line-height) text-(--color-text-secondary)">
          {t("capsule.git.recent")}
        </span>
        <button
          type="button"
          onClick={() => onOpenDockTab("review")}
          className="inline-flex h-(--layout-control-height) shrink-0 items-center gap-1 rounded-(--radius-control-sm) px-2 text-(length:--font-size-meta) whitespace-nowrap hover:bg-(--color-hover)"
        >
          {t("capsule.git.viewAll")}
          <ChevronRight size={16} strokeWidth={1.5} className="text-(--color-text-secondary)" aria-hidden />
        </button>
      </div>
      <div className="flex flex-col px-2">
        {files.map((file, index) => {
          const name = file.path.split(/[\\/]/).pop() || file.path;
          return (
            <button
              key={`${file.path}-${index}`}
              type="button"
              title={file.path}
              onClick={() => onOpenDockTab("review")}
              className="flex h-(--layout-sidebar-row-height) w-full min-w-0 items-center gap-2 rounded-(--radius-control-sm) px-2 text-left hover:bg-(--color-hover)"
            >
              <span className="min-w-0 flex-1 truncate">{name}</span>
              <ChangeCounts t={t} additions={file.additions} deletions={file.deletions} />
            </button>
          );
        })}
      </div>
    </div>
  );
}

function RunStatusIcon({ status }: { status: SubagentStatus }): React.JSX.Element {
  if (status === "completed") return <CheckCircle2 size={16} strokeWidth={1.5} className="shrink-0 text-(--color-tool-ok)" aria-hidden />;
  if (status === "failed") return <XCircle size={16} strokeWidth={1.5} className="shrink-0 text-(--color-tool-err)" aria-hidden />;
  return <Circle size={16} strokeWidth={1.5} className="shrink-0 text-(--color-text-tertiary)" aria-hidden />;
}

function ActivityPop({
  t,
  runsDetail,
  open,
  onOpenDockTab,
  onCancelRun,
}: Pick<CapsulePopsProps, "t" | "runsDetail" | "onOpenDockTab" | "onCancelRun"> & { open: boolean }): React.JSX.Element {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!open || runsDetail.running.length === 0) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open, runsDetail.running.length]);

  return (
    <div>
      <ul className="m-0 flex list-none flex-col p-0">
        {runsDetail.running.map((run) => (
          <li key={run.childId} className="flex w-full min-w-0 items-center gap-1">
            <button
              type="button"
              title={run.title}
              onClick={() => onOpenDockTab("subagents", { runId: run.childId })}
              className="flex min-w-0 flex-1 items-start gap-2 rounded-(--radius-row) p-2 text-left hover:bg-(--color-hover)"
            >
              <RunFace className="mt-1" />
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="truncate leading-(--line-height-small)">{run.title}</span>
                <span className="text-(length:--font-size-meta) leading-(--layout-capsule-secondary-line-height) text-(--color-text-secondary) tabular-nums">
                  {t("capsule.subagents.elapsed")} {formatRunDuration(t, run.startedAt, now)}
                </span>
              </span>
            </button>
            {onCancelRun && (
              <button
                type="button"
                aria-label={`${t("capsule.stop")} ${run.title}`}
                onClick={() => onCancelRun(run.childId)}
                className="mr-2 inline-flex h-(--layout-control-height) shrink-0 items-center gap-1 self-end rounded-(--radius-control-sm) border border-(--color-capsule-border) px-1 pl-2 whitespace-nowrap hover:bg-(--color-hover)"
              >
                <Square size={12} strokeWidth={1.5} aria-hidden />
                {t("capsule.stop")}
              </button>
            )}
          </li>
        ))}
        {runsDetail.finished.map((run) => (
          <li key={run.childId}>
            <button
              type="button"
              title={run.title}
              onClick={() => onOpenDockTab("subagents", { archive: true })}
              className="flex w-full min-w-0 items-start gap-2 rounded-(--radius-row) p-2 text-left hover:bg-(--color-hover)"
            >
              <span className="mt-1"><RunStatusIcon status={run.status} /></span>
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="truncate leading-(--line-height-small)">{run.title}</span>
                <span className="text-(length:--font-size-meta) leading-(--layout-capsule-secondary-line-height) text-(--color-text-secondary) tabular-nums">
                  {t(`dock.status.${run.status}`)} · {relativeTime(t, run.endedAt ?? run.startedAt, now)}
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <div className="mt-1 flex items-center gap-1 border-t border-(--color-hairline) pt-1">
        <button
          type="button"
          onClick={() => onOpenDockTab("subagents", { archive: true })}
          className="inline-flex h-(--layout-control-height) min-w-0 flex-1 items-center gap-1 rounded-(--radius-control-sm) px-2 text-(length:--font-size-meta) hover:bg-(--color-hover)"
        >
          <Bot size={16} strokeWidth={1.5} className="shrink-0 text-(--color-text-secondary)" aria-hidden />
          <span className="truncate">{t("capsule.subagents.directory")}</span>
          <span className="font-mono text-(--color-text-secondary) tabular-nums">{runsDetail.finished.length}</span>
          <ChevronRight size={16} strokeWidth={1.5} className="shrink-0 text-(--color-text-secondary)" aria-hidden />
        </button>
      </div>
    </div>
  );
}

export function CapsulePops(props: CapsulePopsProps): React.JSX.Element {
  const { t, openKind, position, setPopRef, popId, todosDetail } = props;
  return (
    <>
      <PopShell kind="todo" open={openKind === "todo"} position={position} label={t("capsule.process")} popId={popId} setPopRef={setPopRef}>
        <TodoList todos={todosDetail ?? []} />
      </PopShell>
      <PopShell kind="git" open={openKind === "git"} position={position} label={t("chat.summary.changes")} popId={popId} setPopRef={setPopRef}>
        <FileChangesPop t={t} filesDetail={props.filesDetail} onOpenDockTab={props.onOpenDockTab} />
      </PopShell>
      <PopShell kind="activity" open={openKind === "activity"} position={position} label={t("capsule.subagents")} popId={popId} setPopRef={setPopRef}>
        <ActivityPop
          t={t}
          runsDetail={props.runsDetail}
          open={openKind === "activity"}
          onOpenDockTab={props.onOpenDockTab}
          onCancelRun={props.onCancelRun}
        />
      </PopShell>
    </>
  );
}
