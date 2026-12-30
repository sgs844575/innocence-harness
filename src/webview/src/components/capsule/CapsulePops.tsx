import { useMemo } from "react";
import { ChevronRight } from "lucide-react";
import type { ReviewFileEntry } from "../../../../shared/ipc";
import { ActivityPop } from "./ActivityPop";
import { recentChangedFiles, type CapsuleKind } from "../../state/capsuleRow";
import { ChangeCounts } from "../ChangeCounts";
import { TodoList } from "../TodoList";
import type { TodoItem } from "../chat/toolRows";
import type { CapsulePopPosition } from "./useCapsulePop";
import type { PrimaryDockTab } from "./CapsuleRow";
import type { RunItem } from "../dock/RunPresentation";

export type CapsuleRunRow = RunItem;

export interface CapsuleRunsDetail {
  sessionId?: string;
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
  onDismissActivity?: () => void;
  setPopRef: (kind: CapsuleKind, element: HTMLDivElement | null) => void;
  popId: (kind: CapsuleKind) => string;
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
      className={kind === "activity"
        ? "dropdown-in fixed z-[44] w-(--layout-capsule-pop-width) max-h-[60dvh] flex-col rounded-(--radius-pop) border border-(--color-border) bg-(--color-popup) shadow-(--shadow-pop) " + (open ? "flex" : "hidden")
        : "dropdown-in fixed z-[44] w-(--layout-capsule-pop-width) max-h-[60dvh] overflow-y-auto rounded-(--radius-pop) border border-(--color-capsule-border) bg-(--color-raised) p-2 text-(length:--font-size-body) leading-(--layout-capsule-line-height) shadow-(--shadow-status-pop)"}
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
      <PopShell kind="activity" open={openKind === "activity"} position={position} label={t("subagent.agents")} popId={popId} setPopRef={setPopRef}>
        {openKind === "activity" && <ActivityPop t={t} runsDetail={props.runsDetail}
          onOpenDockTab={props.onOpenDockTab} onCancelRun={props.onCancelRun} onDismissActivity={props.onDismissActivity} />}
      </PopShell>
    </>
  );
}
