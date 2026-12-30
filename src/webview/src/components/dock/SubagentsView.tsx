import { Archive, Bot, ChevronLeft, ChevronRight, LoaderCircle } from "lucide-react";
import { groupRunsByLiveness, type SubagentRun } from "../../state/subagentRuns";
import type { SubagentSource } from "../../state/subagentIdentity";
import { flatAction, ink, presentRun, RunNotice, RunRow, subtext, useRunTime, type Translate } from "./RunPresentation";

export { isRunning } from "./RunPresentation";

export function RunCard({ t, run, onOpen, onStop, stopDisabled, parentTitle, now = Date.now() }: {
  t: Translate;
  run: SubagentRun;
  onOpen: () => void;
  onStop?: () => void;
  stopDisabled?: boolean;
  parentTitle?: string;
  now?: number;
}) {
  return <RunRow t={t} run={presentRun(run, t, parentTitle)} onOpen={onOpen} now={now} place="dock"
    onStop={stopDisabled ? undefined : onStop} />;
}

export function GroupTitle({ title, count, children }: {
  title: string; count?: number; children?: React.ReactNode;
}) {
  return <div className="flex min-h-(--layout-control-height) min-w-0 items-center gap-2">
    <h2 className="text-(length:--font-size-body) font-(--font-weight-emphasis) text-(--color-foreground-strong)">{title}</h2>
    {count !== undefined && <span className={"font-mono text-(length:--font-size-meta) tabular-nums " + subtext}>{count}</span>}
    {children}
  </div>;
}

export function ArchiveButton({ t, onOpen }: { t: Translate; onOpen: () => void }) {
  return <button type="button" onClick={onOpen} data-testid="subagent-archive"
    className={"ml-auto text-(length:--font-size-meta) " + flatAction + " " + ink}>
    {t("subagent.archiveAll")}
    <ChevronRight size={13} strokeWidth={1.5} aria-hidden />
  </button>;
}

export function ArchiveIssue({ t, source }: { t: Translate; source?: SubagentSource }) {
  if (source?.state === "loading") {
    return <div role="status" className={"flex flex-col items-center justify-center gap-2 py-6 text-(length:--font-size-small) " + subtext}>
      <LoaderCircle size={22} strokeWidth={1.5} aria-hidden className="animate-spin [animation-duration:var(--duration-slow)] motion-reduce:animate-none" />
      {t("subagent.loadTitle")}
    </div>;
  }
  if (source?.state !== "error") return null;
  return <>
    <RunNotice error action={<button type="button" onClick={source.onRetry}
      data-testid="subagent-retry" className={flatAction}>{t("subagent.retry")}</button>}>
      {t("subagent.errorTitle")}
    </RunNotice>
    <p className={"text-(length:--font-size-small) " + subtext}>{t("subagent.errorBody")}</p>
  </>;
}

const empty = "flex min-h-[60%] flex-col items-center justify-center gap-2 text-center text-(length:--font-size-small) " + subtext;

interface ListProps {
  t: Translate;
  runs: SubagentRun[];
  source?: SubagentSource;
  onOpen: (childId: string) => void;
  archive?: boolean;
  onArchive?: (open: boolean) => void;
  onCancelRun?: (childId: string) => void;
}

function LiveList({ t, runs, onOpen, onCancelRun, source }: ListProps) {
  const now = useRunTime(runs.length > 0);
  return <>
    <GroupTitle title={t("subagent.liveTitle")} count={runs.length} />
    {runs.length ? (
      <ul>
        {runs.map(run => <RunCard key={JSON.stringify([run.childId, run.parentInvocationId])}
          t={t} run={run} now={now} parentTitle={source?.title} onOpen={() => onOpen(run.childId)}
          onStop={onCancelRun && (() => onCancelRun(run.childId))} />)}
      </ul>
    ) : <p className={"py-4 text-(length:--font-size-small) " + subtext}>{t("subagent.noLive")}</p>}
    {runs.some(run => !run.stopping && (!onCancelRun || !run.canCancel)) && <RunNotice>{t("subagent.stopNo")}</RunNotice>}
  </>;
}

/** 实况可独立显示；归档未读取完成时既不显示旧列表，也不假设总数为零。 */
export function SubagentsList({ t, runs, onOpen, archive = false, onArchive, onCancelRun, source }: ListProps) {
  const { running, completed } = groupRunsByLiveness(runs);
  const issue = source?.state === "error" || source?.state === "loading";
  const showAll = !archive && completed.length > 3 && !issue;
  const history = <>
    <GroupTitle title={t(archive ? "subagent.archived" : "subagent.archiveTitle")} count={issue ? undefined : completed.length}>
      {showAll && onArchive && <ArchiveButton t={t} onOpen={() => onArchive(true)} />}
    </GroupTitle>
    {issue ? <ArchiveIssue t={t} source={source} /> : completed.length ? (
      <ul>
        {(archive ? completed : completed.slice(0, 3)).map(run => (
          <RunCard key={run.childId} t={t} run={run} parentTitle={source?.title} onOpen={() => onOpen(run.childId)} />
        ))}
      </ul>
    ) : <div role="status" className={empty}><Archive size={22} strokeWidth={1.5} aria-hidden />{t("subagent.noArchive")}</div>}
  </>;
  return <section key={archive ? "archive" : "list"} tabIndex={0}
    aria-label={t(archive ? "subagent.archived" : "subagent.agents")}
    className="scrollbar-thin min-h-0 min-w-0 flex-1 scroll-py-4 overflow-y-auto py-4 pr-6 pl-4 focus-visible:-outline-offset-2">
    {source?.state === "gone" ? (
      <RunNotice error action={<button type="button" onClick={source.onReturn}
        data-testid="subagent-return" className={flatAction}>{t("subagent.backSession")}</button>}>
        {t("subagent.sourceGone")}
      </RunNotice>
    ) : archive ? <>
      <button type="button" data-testid="subagent-archive-back" onClick={() => onArchive?.(false)}
        className={"mb-3 -ml-2 text-(length:--font-size-small) " + flatAction + " " + subtext}>
        <ChevronLeft size={15} strokeWidth={1.5} aria-hidden />{t("subagent.toLive")}
      </button>
      {history}
    </> : <>
      {source?.unlinked && <RunNotice>{t("subagent.unlinked")}</RunNotice>}
      {!issue && !runs.length ? (
        <div role="status" className={empty}><Bot size={22} strokeWidth={1.5} aria-hidden />{t("subagent.none")}</div>
      ) : <>
        <LiveList t={t} runs={running} onOpen={onOpen} onCancelRun={onCancelRun} source={source} />
        {(issue || completed.length > 0) && <div className="mt-3 border-t border-(--color-hairline) pt-4">{history}</div>}
      </>}
    </>}
  </section>;
}
