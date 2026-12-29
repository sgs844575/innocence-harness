import {
  ArrowLeft, ArrowUpRight, CircleAlert, CircleCheck, CircleDashed, CircleStop, Clock3, FileDiff, History,
  LoaderCircle, MessagesSquare, MousePointer2, Pencil, Play, Timer, TriangleAlert,
} from "lucide-react";
import { memo, useLayoutEffect, useMemo, useRef } from "react";
import type { AutomationRunView } from "../../../../../shared/automationIpc";
import { capped, trialIssue } from "../automationListModel";
import type { AutomationHistoryProps, AutomationTranslate } from "../contracts";
import { canLocate } from "./historyModel";
import { useAutomationHistory, type RecordLocation } from "./useAutomationHistory";
import "./automationHistory.css";

const statusIcons = {
  completed: CircleCheck, failed: CircleAlert, cancelled: CircleStop, interrupted: CircleDashed,
  unknown: TriangleAlert, reserved: Clock3, running: LoaderCircle,
};
const sourceIcons = { manual: MousePointer2, schedule: Clock3, idle: Timer };
const icon = { size: 15, strokeWidth: 1.5, "aria-hidden": true } as const;

function dates(locale: string) {
  const language = locale === "zh-CN" ? locale : "en-US";
  const day = new Intl.DateTimeFormat(language, { month: "short", day: "numeric" });
  const time = new Intl.DateTimeFormat(language, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const full = new Intl.DateTimeFormat(language, { dateStyle: "medium", timeStyle: "medium", hourCycle: "h23" });
  return (run: AutomationRunView, t: AutomationTranslate) => {
    const date = new Date(run.startedAt ?? run.reservedAt);
    if (Number.isNaN(date.getTime())) return <span>{t("automation.history.timeUnknown")}</span>;
    const title = (["reservedAt", "startedAt", "endedAt"] as const).flatMap((key) => {
      const value = run[key];
      if (value === undefined || Number.isNaN(new Date(value).getTime())) return [];
      return [t("automation.history." + key) + " " + full.format(value)];
    }).join("\n");
    return <time dateTime={date.toISOString()} title={title}>{day.format(date)} · {time.format(date)}</time>;
  };
}

function summary(run: AutomationRunView, result: RecordLocation | undefined, t: AutomationTranslate) {
  if (run.status === "reserved" || run.status === "running") return t("automation.history.active");
  if (!canLocate(run)) return t("automation.history.notStarted");
  if (!result) return t("automation.history.checking");
  if (result === "failed") return t("automation.history.unverified");
  if (result.kind === "unavailable") return t("automation.history." + result.reason);
  if (result.kind === "task") return t("automation.history.taskHint");
  if (result.changes === "unverified") return t("automation.history.unverified");
  if (result.partial) return t("automation.history.partial");
  if (result.changes === "empty") return t("automation.history.noChanges");
  return result.fileCount === 1 ? t("automation.history.file")
    : t("automation.history.files").replace("{n}", String(result.fileCount));
}

interface RowProps {
  run: AutomationRunView;
  target?: AutomationHistoryProps["sessions"]["targets"][number];
  t: AutomationTranslate;
  date: ReturnType<typeof dates>;
  result?: RecordLocation;
  checking?: string;
  navigable: boolean;
  locate: ReturnType<typeof useAutomationHistory>["locate"];
}

const HistoryRow = memo(function HistoryRow({ run, target, result, t, date, checking, navigable, locate }: RowProps) {
  const Status = statusIcons[run.status];
  const Source = sourceIcons[run.trigger];
  const location = result === "failed" ? undefined : result;
  const linked = location?.kind === "turn";
  const task = location?.kind === "task";
  const lost = location?.kind === "unavailable" && location.reason === "target";
  const hint = run.status === "failed" || run.status === "unknown" || run.status === "interrupted";
  const busy = checking === run.id;
  return (
    <li data-run-id={run.id} className="automation-history-row" tabIndex={-1}>
      <div className="automation-history-meta">
        <span className="automation-history-status" data-status={run.status}>
          <Status {...icon} size={16} className={run.status === "running" ? "animate-spin" : undefined} />
          {t("automation.history." + run.status)}
        </span>
        <span className="automation-history-source"><Source {...icon} size={14} />{t("automation.history." + run.trigger)}</span>
        <span className="automation-history-badge">{t(run.startedAt === undefined
          ? "automation.history.uncounted" : "automation.history.counted")}</span>
        {date(run, t)}
      </div>
      <div className="automation-history-target">
        <MessagesSquare {...icon} />
        <span title={lost || !target ? run.sessionId : target.title} className="min-w-0 truncate">
          {lost || !target ? run.sessionId : target.label}
        </span>
        {linked && <span className="shrink-0 before:content-['·'] before:mr-2">
          {t("automation.history.turn").replace("{n}", String(location.turn))}
        </span>}
      </div>
      {hint && <p className="automation-history-warning">{t("automation.history." + run.status + "Hint")}</p>}
      <div className="automation-history-actions" aria-busy={busy}>
        <span role={result === "failed" ? "alert" : undefined}>
          {busy ? t("automation.history.checking") : summary(run, result, t)}
        </span>
        {result === "failed" && <button type="button" disabled={!!checking} onClick={(event) => {
          event.currentTarget.closest("li")?.focus({ preventScroll: true });
          locate(run, "retry");
        }}>
          {t("automation.history.retry")}
        </button>}
        {navigable && linked && <button type="button" disabled={!!checking} onClick={(event) => {
          event.currentTarget.closest("li")?.focus({ preventScroll: true });
          locate(run, "chat");
        }}>
          <ArrowUpRight {...icon} />{t("automation.history.openTurn")}
        </button>}
        {navigable && (task || (linked && location.changes === "files")) && (
          <button type="button" className="automation-history-secondary" disabled={!!checking} onClick={(event) => {
            event.currentTarget.closest("li")?.focus({ preventScroll: true });
            locate(run, "review");
          }}>
            <FileDiff {...icon} />{t(task ? "automation.history.task" : "automation.history.review")}
          </button>
        )}
      </div>
    </li>
  );
});

export function AutomationHistory(props: AutomationHistoryProps) {
  const { t, item, sessions, onBack, onEdit, onTrial, trialDisabled, onNavigate } = props;
  const { scroll, phase, rows, locations, checking, retry, locate } = useAutomationHistory(props);
  const back = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { back.current?.focus({ preventScroll: true }); }, [item.id, item.createdAt]);
  const targets = useMemo(() => new Map(sessions.targets.map((target) => [target.value, target])), [sessions.targets]);
  const locale = t("automation.history.locale");
  const date = useMemo(() => dates(locale), [locale]);
  const used = item.runCount ?? 0;
  const limited = item.maxRuns !== undefined;
  const unavailable = trialDisabled && trialIssue(item, sessions);
  const reason = checking ? t("automation.history.checking") : unavailable ? t(unavailable) : undefined;
  const quota = t(limited ? "automation.history.limited" : used === 1 ? "automation.history.usedOne" : "automation.history.used")
    .replace("{used}", String(used)).replace("{max}", String(item.maxRuns));
  return (
    <div className="automation-history">
      <header className="automation-history-header">
        <button type="button" ref={back} className="automation-history-back" aria-label={t("automation.history.back")} onClick={onBack}>
          <ArrowLeft {...icon} />
        </button>
        <h1>{t("automation.history.title")}</h1>
        <div className="flex items-center gap-2">
          <button type="button" disabled={!!checking} onClick={onEdit}>
            <Pencil {...icon} />{t("automation.history.edit")}
          </button>
          <button type="button" className="automation-history-secondary" disabled={trialDisabled || !!checking}
            title={reason} aria-description={reason} onClick={onTrial}>
            <Play {...icon} />{t("automation.history.trial")}
          </button>
        </div>
      </header>
      <div ref={scroll} role="region" className="automation-history-scroll scrollbar-thin" tabIndex={0} aria-label={t("automation.history.title")}>
        <div className="mx-auto w-full max-w-(--layout-content-max)">
          <div className="automation-history-name">
            <h2>{item.name}</h2>
            <span className="automation-history-badge" data-capped={capped(item)}>{quota}</span>
          </div>
          <p className="automation-history-hint">{t("automation.history.hint")}</p>
          {phase === "failed" ? (
            <div className="automation-history-empty">
              <CircleAlert {...icon} size={20} />
              <p role="alert">{t("automation.history.loadFailed")}</p>
              <button type="button" className="automation-history-secondary" onClick={() => {
                back.current?.focus({ preventScroll: true });
                retry();
              }}>{t("automation.history.retry")}</button>
            </div>
          ) : rows.length ? (
            <ul className="pt-4" aria-busy={phase === "loading"}>
              {rows.map((run) => <HistoryRow key={run.id} run={run} t={t} target={targets.get(run.sessionId)} date={date}
                checking={checking} result={locations?.get(run.id)} navigable={!!onNavigate} locate={locate} />)}
            </ul>
          ) : (
            <div role="status" className="automation-history-empty">
              {phase === "loading" ? <LoaderCircle {...icon} className="animate-spin" /> : <History {...icon} size={20} />}
              {t(phase === "loading" ? "automation.history.loading" : "automation.history.empty")}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
