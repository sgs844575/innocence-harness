import { useLayoutEffect, useRef } from "react";
import { ChevronLeft, Folder, MessagesSquare } from "lucide-react";
import type { SubagentSource } from "../../state/subagentIdentity";
import type { SubagentRun } from "../../state/subagentRuns";
import { ArchiveIssue } from "./SubagentsView";
import {
  flatAction, isRunning, presentRun, RunDuration, RunIcon, RunNotice, RunNumber,
  RunState, StopRun, subtext, useRunTime, type Translate,
} from "./RunPresentation";

export function RunDetailHeader({ t, run, source, onBack, onCancelRun }: {
  t: Translate;
  run: SubagentRun;
  source?: SubagentSource;
  onBack: () => void;
  onCancelRun?: (childId: string) => void;
}) {
  const item = presentRun(run, t, source?.title);
  const live = isRunning(run);
  const now = useRunTime(live);
  const heading = useRef<HTMLHeadingElement>(null);
  const header = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (header.current) header.current.scrollTop = 0;
    heading.current?.focus({ preventScroll: true });
  }, [run.parentSessionId, run.childId, source?.focusRequest]);

  const ParentIcon = source?.auxiliary ? MessagesSquare : Folder;
  const label = source?.auxiliary ? t("subagent.auxTab") + " / " + source.title
    : [source?.projectTitle, source?.title || t("subagent.conversation")].filter(Boolean).join(" / ");
  return <header ref={header} className="scrollbar-thin max-h-[55%] shrink-0 overflow-y-auto pt-4 pr-6 pl-4">
    <button type="button" onClick={onBack} data-testid="subagent-detail-back"
      className={"mb-3 -ml-2 text-(length:--font-size-small) " + flatAction + " " + subtext}>
      <ChevronLeft size={14} strokeWidth={1.5} aria-hidden />{t("subagent.back")}
    </button>
    <div className="flex min-w-0 items-start gap-2">
      <RunIcon run={item} />
      <h2 ref={heading} tabIndex={-1} data-testid="subagent-detail-title" data-child-id={run.childId}
        className="min-w-0 text-(length:--font-size-heading) leading-(--line-height-heading) font-(--font-weight-emphasis) text-(--color-foreground-strong) [overflow-wrap:anywhere] focus-visible:outline-(length:--focus-ring-width) focus-visible:outline-offset-(--focus-ring-offset) focus-visible:outline-(--color-accent)">
        {item.title}
      </h2>
      <span className="mt-0.5 shrink-0"><RunNumber run={item} /></span>
    </div>
    {item.summary && <p className={"pt-2 text-(length:--font-size-small) leading-(--line-height-body) [overflow-wrap:anywhere] " + subtext}>
      {item.summary}
    </p>}
    <div className="mt-3 mb-2 flex min-w-0 flex-wrap items-center gap-2">
      <RunState run={item} t={t} />
      <RunDuration run={item} now={now} t={t} />
      <StopRun t={t} run={item} place="detail" onStop={onCancelRun && (() => onCancelRun(run.childId))}
        focus={() => heading.current?.focus({ preventScroll: true })} />
    </div>
    <div className={"flex min-w-0 items-center gap-2 border-b border-(--color-hairline) pt-1 pb-4 text-(length:--font-size-meta) " + subtext}>
      <ParentIcon size={14} strokeWidth={1.5} className="shrink-0" aria-hidden />
      <span className="truncate" title={label}>{label}</span>
    </div>
    {live && !run.stopping && (run.cancelFailed
      ? <RunNotice error>{t("subagent.denyText")}</RunNotice>
      : (!run.canCancel || !onCancelRun) && <RunNotice>{t("subagent.stopNo")}</RunNotice>)}
    {run.partial && <ArchiveIssue t={t} source={source} />}
  </header>;
}
