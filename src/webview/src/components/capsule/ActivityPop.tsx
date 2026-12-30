import { useLayoutEffect, useRef } from "react";
import { Bot, ChevronRight, X } from "lucide-react";
import { flatAction, focusRun, ink, isRunning, RunNotice, RunRow, subtext, useRunTime } from "../dock/RunPresentation";
import { GroupTitle } from "../dock/SubagentsView";
import type { CapsulePopsProps, CapsuleRunRow } from "./CapsulePops";

type Props = Pick<CapsulePopsProps, "t" | "runsDetail" | "onCancelRun" | "onOpenDockTab" | "onDismissActivity">;

export function ActivityPop({ t, runsDetail, onCancelRun, onOpenDockTab, onDismissActivity }: Props) {
  const panel = useRef<HTMLDivElement>(null);
  const focused = useRef<HTMLElement | null>(null);
  const close = useRef<HTMLButtonElement>(null);
  const owned = (run: CapsuleRunRow) => runsDetail.sessionId === undefined || run.parentSessionId === runsDetail.sessionId;
  const live = runsDetail.running.filter(run => owned(run) && isRunning(run));
  const past = runsDetail.finished.filter(run => owned(run) && !isRunning(run));
  const now = useRunTime(live.length > 0);

  useLayoutEffect(() => {
    const last = focused.current;
    if (!last || last.isConnected || document.activeElement !== document.body || !panel.current) return;
    if (!last.dataset.childId || !focusRun(panel.current, last.dataset.childId)) close.current?.focus({ preventScroll: true });
  });

  const rows = (items: CapsuleRunRow[]) => <ul>
    {items.map(run => <RunRow key={JSON.stringify([run.parentSessionId, run.childId, run.parentInvocationId])}
      t={t} run={run} now={now} place="capsule" onOpen={() => onOpenDockTab("subagents", { runId: run.childId })}
      onStop={onCancelRun && (() => onCancelRun(run.childId))} />)}
  </ul>;
  return <>
    <div className="flex shrink-0 items-center gap-2 px-3 py-2">
      <Bot size={16} strokeWidth={1.5} aria-hidden />
      <strong className="font-(--font-weight-emphasis) text-(--color-foreground-strong)">{t("subagent.agents")}</strong>
      <button ref={close} type="button" data-testid="capsule-activity-close" onClick={onDismissActivity}
        aria-label={t("subagent.close")} title={t("subagent.close")}
        className={"ml-auto grid size-(--layout-control-height) place-items-center rounded-(--radius-control-sm) hover:bg-(--color-hover) " + subtext}>
        <X size={15} strokeWidth={1.5} aria-hidden />
      </button>
    </div>
    <div ref={panel} onFocusCapture={event => { focused.current = event.target; }}
      className="scrollbar-thin min-h-0 flex-1 scroll-py-3 overflow-y-auto px-4 py-1">
      {live.length > 0 && rows(live)}
      {live.some(run => !run.stopping && (!run.canCancel || !onCancelRun)) && <RunNotice>{t("subagent.stopNo")}</RunNotice>}
      {past.length > 0 && <>
        <GroupTitle title={t("subagent.archived")} count={past.length} />
        {rows(past.slice(0, 2))}
      </>}
      {!live.length && !past.length && <p role="status" className={"py-4 text-center text-(length:--font-size-small) " + subtext}>
        {t("subagent.none")}
      </p>}
    </div>
    <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-(--color-hairline) px-3 py-2">
      <button type="button" data-testid="capsule-activity-list" onClick={() => onOpenDockTab("subagents")}
        className={flatAction + " text-(length:--font-size-small)"}>{t("subagent.seeList")}</button>
      {past.length > 0 && <button type="button" data-testid="capsule-activity-archive" onClick={() => onOpenDockTab("subagents", { archive: true })}
        className={flatAction + " text-(length:--font-size-meta) " + ink}>
        {t("subagent.archiveAll")}<ChevronRight size={14} strokeWidth={1.5} aria-hidden />
      </button>}
    </footer>
  </>;
}
