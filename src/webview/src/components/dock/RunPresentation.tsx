import { useEffect, useRef, useState } from "react";
import {
  CircleAlert, CircleCheck, CircleDashed, CircleSlash, CircleX, Clock3, Info, LoaderCircle, Square,
} from "lucide-react";
import { runName, runNumber, runStatus, runSummary } from "../../state/subagentIdentity";
import { formatRunDuration, type SubagentRun } from "../../state/subagentRuns";

export type Translate = (key: string) => string;

export function focusRun(container: HTMLElement, id: string) {
  const row = Array.from(container.querySelectorAll<HTMLButtonElement>('[data-testid="subagent-open"]'))
    .find(button => button.dataset.childId === id);
  row?.focus();
  return !!row;
}

export interface RunItem extends Pick<SubagentRun,
  "childId" | "parentInvocationId" | "status" | "startedAt" | "endedAt" | "shortId" |
  "phase" | "canCancel" | "stopping" | "cancelFailed" | "resumed"
> {
  title: string;
  summary?: string;
  parentSessionId?: string;
  parentTitle?: string;
}

export function presentRun(run: SubagentRun, t: Translate, parentTitle?: string): RunItem {
  const { childId, parentInvocationId, parentSessionId, status, startedAt, endedAt, phase, canCancel,
    stopping, cancelFailed, resumed } = run;
  return {
    childId, parentInvocationId, parentSessionId, status, startedAt, endedAt, phase, canCancel, stopping, cancelFailed,
    resumed, parentTitle, title: runName(run, t), shortId: runNumber(run), summary: runSummary(run),
  };
}

export const subtext = "text-[color:color-mix(in_srgb,var(--color-foreground)_74%,var(--color-background))]";
export const ink = "text-[color:color-mix(in_srgb,var(--color-accent)_45%,var(--color-foreground))]";
const alert = "text-[color:color-mix(in_srgb,var(--color-tool-err)_65%,var(--color-foreground))]";
const good = "text-[color:color-mix(in_srgb,var(--color-tool-ok)_65%,var(--color-foreground))]";
const warning = "text-[color:color-mix(in_srgb,var(--color-tool-warn)_64%,var(--color-foreground))]";
export const flatAction = "inline-flex min-h-(--layout-control-height) min-w-0 items-center gap-1 rounded-(--radius-control-sm) px-2 hover:bg-(--color-hover) active:bg-(--color-selected) transition-colors duration-(--duration-quick) motion-reduce:transition-none";
const digits = "shrink-0 whitespace-nowrap font-mono text-(length:--font-size-meta) leading-(--line-height-meta) font-normal tabular-nums";

export const isRunning = (run: Pick<RunItem, "status">) => run.status === "running" || run.status === "started";
const kind = (run: RunItem) => !isRunning(run) ? run.status : run.stopping ? "stopping" : run.phase ?? "progress";
const liveColor = "bg-[color-mix(in_srgb,var(--color-accent)_10%,transparent)]";
const styles = {
  progress: [CircleDashed, ink, liveColor],
  started: [CircleDashed, ink, liveColor],
  running: [LoaderCircle, ink, liveColor],
  stopping: [LoaderCircle, ink, liveColor],
  queued: [Clock3, warning, "bg-[color-mix(in_srgb,var(--color-tool-warn)_10%,transparent)]"],
  completed: [CircleCheck, good, "bg-[color-mix(in_srgb,var(--color-tool-ok)_10%,transparent)]"],
  failed: [CircleX, alert, "bg-[color-mix(in_srgb,var(--color-tool-err)_10%,transparent)]"],
  cancelled: [CircleSlash, subtext, "bg-(--color-hover)"],
} as const;

export function RunIcon({ run, boxed }: { run: RunItem; boxed?: boolean }) {
  const [Icon, color, background] = styles[kind(run)];
  return (
    <span aria-hidden className={'grid shrink-0 place-items-center ' + color + (boxed
      ? ' size-(--space-7) rounded-(--radius-row) ' + background : ' h-(--space-5)')}>
      <Icon size={16} strokeWidth={1.5} className={Icon === LoaderCircle
        ? "animate-spin [animation-duration:var(--duration-slow)] motion-reduce:animate-none" : undefined} />
    </span>
  );
}

export function RunNumber({ run }: { run: RunItem }) {
  return <span title={run.childId} className={digits + " text-[color:color-mix(in_srgb,var(--color-foreground)_65%,var(--color-background))]"}>
    {runNumber(run)}
  </span>;
}

export function useRunTime(live: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!live) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  return now;
}

export function RunDuration({ run, t, now }: { run: RunItem; t: Translate; now: number }) {
  const end = isRunning(run) ? now : run.endedAt;
  if (!Number.isSafeInteger(run.startedAt) || run.startedAt <= 0 || end === undefined ||
    !Number.isSafeInteger(end) || end < run.startedAt) return null;
  const time = formatRunDuration(t, run.startedAt, end);
  return <span data-testid="subagent-duration" className={digits + " " + subtext}
    title={t("subagent.time").replace("{time}", time)}>{time}</span>;
}

function status(run: RunItem, t: Translate) {
  return runStatus(run, t) + (run.resumed ? " · " + t("subagent.continued") : "");
}

export function RunState({ run, t }: { run: RunItem; t: Translate }) {
  return <span role="status" className={"flex min-h-(--space-5) items-center text-(length:--font-size-meta) leading-(--line-height-meta) "
    + styles[kind(run)][1]}>{status(run, t)}</span>;
}

export function RunNotice({ children, error, action }: {
  children: React.ReactNode; error?: boolean; action?: React.ReactNode;
}) {
  const Icon = error ? CircleAlert : Info;
  return <div role={error ? "alert" : "status"} className={
    "my-3 grid grid-cols-[auto_minmax(0,1fr)] items-start gap-2 rounded-(--radius-row) border border-(--color-border) p-3 text-(length:--font-size-small) "
      + (error ? alert : subtext)}>
    <Icon size={15} strokeWidth={1.5} aria-hidden className="mt-0.5" />
    <span className="[overflow-wrap:anywhere]">{children}</span>
    {action && <div className="col-start-2 text-(--color-foreground)">{action}</div>}
  </div>;
}

type Place = "dock" | "detail" | "capsule";
type StopProps = {
  run: RunItem; t: Translate; onStop?: () => void; place: Place; focus: () => void;
};

export function StopRun({ run, t, onStop, place, focus }: StopProps) {
  if (!isRunning(run)) return null;
  const allowed = run.canCancel === true && !!onStop && !run.stopping;
  const description = allowed ? undefined : t(run.stopping ? "subagent.stopping" : "subagent.stopNo");
  const values = { name: run.title || t("subagent.agent"), ref: runNumber(run), parent: run.parentTitle || t("subagent.conversation") };
  const label = t("subagent.stopOne").replace(/\{(name|ref|parent)\}/g, (_, key: keyof typeof values) => values[key]);
  const position = place === "detail" ? "ml-auto" : place === "dock"
    ? "absolute right-0 bottom-(--layout-row-padding-inline)" : "absolute right-0 bottom-(--layout-capsule-gap)";
  return <button type="button" disabled={!allowed} aria-label={label} title={description ?? label} aria-description={description}
    data-testid="subagent-stop" data-child-id={run.childId} data-agent-place={place}
    className={"inline-flex min-h-(--space-6) shrink-0 items-center gap-1 rounded-(--radius-control-sm) border border-(--color-border) bg-(--color-background) px-2 text-(length:--font-size-meta) transition-colors duration-(--duration-quick) enabled:hover:border-(--color-border-hover) enabled:hover:text-(--color-tool-err) disabled:cursor-not-allowed disabled:opacity-(--state-disabled-opacity) motion-reduce:transition-none " + subtext + " " + position}
    onClick={event => {
      if (!allowed || event.detail > 1) return;
      focus();
      onStop();
    }}>
    <Square size={11} strokeWidth={1.5} className={alert} aria-hidden />
    {t("subagent.stop")}
  </button>;
}

export function RunRow({ run, t, place, now, onOpen, onStop }: Omit<StopProps, "focus"> & {
  now: number; onOpen: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const compact = place === "capsule";
  const name = run.title || t("subagent.agent");
  const label = [name, runNumber(run), status(run, t), run.summary, run.parentTitle].filter(Boolean).join(" · ");
  return <li>
    <div className="relative flex min-w-0 items-center rounded-(--radius-row) transition-colors duration-(--duration-quick) hover:bg-(--color-hover) motion-reduce:transition-none">
      <button type="button" ref={button} onClick={onOpen} aria-label={label}
        data-testid="subagent-open" data-child-id={run.childId} data-agent-place={place}
        className={"flex min-w-0 flex-1 items-start gap-2 rounded-(--radius-row) text-left focus-visible:-outline-offset-2 " + (compact ? "py-2" : "py-3")}>
        <RunIcon run={run} boxed />
        <span className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-1">
          <span className="flex min-h-(--space-5) min-w-0 items-center justify-between gap-2">
            <span className={"flex min-w-0 items-center gap-2 font-(--font-weight-emphasis) text-(--color-foreground-strong) "
              + (compact ? "text-(length:--font-size-small)" : "text-(length:--font-size-body)")}>
              <span className="truncate" title={name}>{name}</span>
              <RunNumber run={run} />
            </span>
            <RunDuration run={run} t={t} now={now} />
          </span>
          {run.summary && <span className={"truncate text-(length:--font-size-small) leading-(--line-height-small) " + subtext}
            title={run.summary}>{run.summary}</span>}
          <span className={isRunning(run) ? "mr-(--space-16)" : undefined}><RunState run={run} t={t} /></span>
        </span>
      </button>
      <StopRun t={t} run={run} place={place} onStop={onStop} focus={() => button.current?.focus({ preventScroll: true })} />
    </div>
    {isRunning(run) && run.cancelFailed && !run.stopping && <RunNotice error>{t("subagent.denyText")}</RunNotice>}
  </li>;
}
