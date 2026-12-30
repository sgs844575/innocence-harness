import {
  ArrowLeft, ChevronRight, CircleAlert, CircleCheck, CircleDashed, CircleStop, Clock3, Folder, History,
  LoaderCircle, MessagesSquare, MousePointer2, Pencil, Play, Plus, RefreshCw, Search, SearchX, Sparkles, Timer,
  Trash2, TriangleAlert, Workflow,
} from "lucide-react";
import { useId, useRef, type RefObject } from "react";
import type { AutomationDefinition, AutomationRunView } from "../../../../shared/automationIpc";
import type { AutomationControls, AutomationRunState } from "../../state/useAutomationRun";
import { AutomationBudgetHint, useAutomationBudgetActions, type ShowBudget } from "../budget/jobs/AutomationBudgetActions";
import { Switch } from "../ui/Switch";
import { activeRun, capped, matches, missingTarget, runCount, trialIssue, triggerInfo, type Filter } from "./automationListModel";
import type { AutomationTranslate } from "./contracts";
import { writing, type AutomationListState } from "./useAutomationList";

export type RowAction = "edit" | "history" | "trial" | "delete" | "toggle";
export interface ListFilter { filter: Filter; query: string }

interface Props {
  t: AutomationTranslate;
  catalog: AutomationListState;
  controls: AutomationControls;
  onBack: () => void;
  create: (generate: boolean) => void;
  action: (name: RowAction, item: AutomationDefinition, source: HTMLElement) => void;
  showBudget: ShowBudget;
  search: ListFilter;
  changeSearch: (next: ListFilter) => void;
  scroll: RefObject<HTMLDivElement | null>;
}

const triggers = { manual: MousePointer2, idle: Timer, schedule: Clock3 };
const statuses = {
  completed: CircleCheck, failed: CircleAlert, cancelled: CircleStop, interrupted: CircleDashed,
  unknown: TriangleAlert, running: LoaderCircle, reserved: Clock3,
};
const filters = ["all", "enabled", "disabled"] as const;

function when(run: AutomationRunView, t: AutomationTranslate) {
  const time = new Date(run.endedAt ?? run.startedAt ?? run.reservedAt);
  if (!Number.isFinite(time.getTime())) return "";
  const locale = t("automation.list.locale");
  const day = locale === "zh-CN" ? (time.getMonth() + 1) + " 月 " + time.getDate() + " 日" :
    time.toLocaleDateString(locale, { month: "short", day: "numeric" });
  return day + " · " + time.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
}

export function TrialFeedback({ t, item, run, sessions }: {
  t: AutomationTranslate; item: AutomationDefinition; run?: AutomationRunState; sessions: AutomationControls["sessions"];
}) {
  if (!run || run.createdAt !== item.createdAt || item.targetUnavailable || run.binding !== item.targetSessionId ||
      run.previousRunId !== item.latestRun?.id || run.previousCount !== (item.runCount ?? 0) || activeRun(item)) return null;
  const target = sessions.targets.find((row) => row.value === run.target.value);
  if (!target || target.path !== run.target.path || target.createdAt !== run.target.createdAt ||
      target.generation !== run.target.generation) return null;
  const failed = run.status === "failed" || run.status === "unconfirmed";
  const neutral = run.status === "completed" || run.status === "cancelled";
  if (neutral ? item.latestRun : run.submittedAt !== item.updatedAt) return null;
  const Icon = run.status === "pending" ? Clock3 : run.status === "unconfirmed" ? TriangleAlert : statuses[run.status];
  const message = run.status === "unconfirmed" ? "automation.list.unconfirmed" : "automation." + run.status;
  return <div className={"auto-row-note auto-" + run.status} role={failed ? "alert" : "status"}>
    <Icon size={15} aria-hidden />
    <span>{t(message)}{!item.targetSessionId && run.status !== "pending" && " " + target.label}</span>
  </div>;
}

function Row({ t, item, catalog, controls, action, showBudget }: Pick<Props, "t" | "catalog" | "controls" | "action" | "showBudget"> & {
  item: AutomationDefinition;
}) {
  const { id, name, enabled, latestRun } = item;
  const describe = useId();
  const root = useRef<HTMLLIElement>(null);
  const label = (key: string) => t("automation.list." + key);
  const { sessions, runs } = controls;
  const target = sessions.targets.find((row) => row.value === item.targetSessionId);
  const run = runs.get(id);
  const pending = run?.status === "pending" && run.createdAt === item.createdAt;
  const active = activeRun(item, run);
  const feedback = catalog.feedback.get(id);
  const busy = writing(feedback);
  const budget = useAutomationBudgetActions(t, item, sessions.targets, showBudget, busy);
  const locked = busy || catalog.refreshing.has(id) || catalog.phase !== "ready";
  const reason = trialIssue(item, sessions, run);
  const missing = missingTarget(item, sessions);
  const limited = capped(item);
  const trigger = triggerInfo(item, t);
  const Trigger = triggers[trigger.kind];
  const Target = item.independent ? Folder : MessagesSquare;
  const Status = latestRun ? statuses[latestRun.status] : History;
  const stamp = latestRun && when(latestRun, t);
  const badge = limited ? "limitHit" : missing ? "unavailable" : item.loop ? "loop" : trigger.legacy ? "legacy" : "";
  const hint = missing ? "targetReason" : limited ? "limitAdvice" :
    trigger.legacy && trigger.kind === "manual" ? "legacyNoTime" : !enabled ? "disabledTitle" : "";
  const destination = missing ? label("unavailable") : target ? target.project + " · " + target.chatName :
    !item.targetSessionId ? (pending ? run.target.label : label("perRun")) :
      t(sessions.phase === "failed" ? "automation.targetsFailed" : "automation.loadingTargets");
  const title = (key: string) => label(key) + " · " + name;
  const on = (command: RowAction) => (event: React.MouseEvent<HTMLButtonElement>) => action(command, item, event.currentTarget);
  const history = title("history") + (stamp ? " · " + stamp : "");
  return <li ref={root} className="auto-card" title={item.candidate.reviewSummary} data-automation={id}>
    <div className="auto-head">
      <button type="button" className="auto-btn auto-name" title={name} data-focus="edit"
        disabled={busy} onClick={on("edit")}><span className="auto-clip">{name}</span></button>
      {badge && <span className={"auto-badge" + (limited || missing ? " auto-warn" : "")}
        title={reason ? t(reason) : label(badge)}>{label(badge)}</span>}
      <div className="grow" />
      {busy && <span id={describe} className="auto-writing" role="status"><LoaderCircle size={15} className="auto-spinner" aria-hidden />
        {t("automation." + feedback)}</span>}
      <Switch checked={enabled} label={title(enabled ? "disable" : "enable")} busy={feedback === "saving"}
        disabled={locked || (!enabled && missing)} describedBy={feedback ? describe : undefined}
        onChange={() => {
          const source = root.current?.querySelector<HTMLButtonElement>('[role="switch"]');
          if (source) action("toggle", item, source);
        }} />
      <button type="button" className="auto-btn auto-icon auto-delete" aria-label={t("automation.delete") + " · " + name}
        title={t("automation.delete") + " · " + name} disabled={locked} aria-busy={feedback === "deleting"}
        aria-describedby={feedback ? describe : undefined} onClick={on("delete")}>
        <Trash2 size={16} aria-hidden />
      </button>
    </div>
    <div className="auto-meta">
      <span title={item.candidate.trigger.expression}><Trigger size={14} aria-hidden />{trigger.text}</span>
      <i aria-hidden />
      <span className="auto-target" title={target?.title ?? destination}>
        <Target size={14} aria-hidden /><span className="auto-clip">{destination}</span>
      </span>
      <i aria-hidden />
      <span>{runCount(item, t)}</span>
    </div>
    {budget?.notice}
    {hint && <div className={"auto-hint" + (limited || missing ? " auto-warn" : "")}>
      {hint === "limitAdvice" && budget ? t("budget.jobs.noMore") : label(hint)}
    </div>}
    <div className="auto-foot" data-with-budget={budget ? "" : undefined}>
      <button type="button" className="auto-btn auto-latest" aria-label={history} title={history}
        data-focus="history" aria-description={latestRun ? label(active ? "inProgress" : "latestStatus") : undefined}
        onClick={on("history")}>
        <span className={latestRun ? "auto-" + latestRun.status : ""}>
          <Status size={14} aria-hidden className={latestRun?.status === "running" ? "auto-spinner" : ""} />
          <span className="auto-clip">{latestRun ? label(latestRun.status === "reserved" ? "queued" : latestRun.status)
            : label("noRun")}</span>
        </span>
        {stamp && <time>{stamp}</time>}
        <span className="auto-history-text">· {label("history")}</span><ChevronRight size={13} aria-hidden />
      </button>
      <div className="grow" />
      {budget?.control}
      <button type="button" className="auto-btn auto-ghost" disabled={busy}
        aria-label={title("editShort")} title={title("editShort")} onClick={on("edit")}>
        <Pencil size={15} aria-hidden />{label("editShort")}
      </button>
      <button type="button" className="auto-btn auto-secondary" disabled={locked || !!reason} aria-busy={active}
        aria-label={title("run")} title={reason ? t(reason) : title("run")} onClick={on("trial")}>
        {pending ? <Clock3 size={15} aria-hidden /> : <Play size={15} aria-hidden />}{label("run")}
      </button>
    </div>
    {feedback && !busy && <div id={describe} className="auto-row-note auto-failed" role="alert">
      <CircleAlert size={15} aria-hidden />{label(feedback)}
    </div>}
    {!budget?.notice && <TrialFeedback item={item} run={run} sessions={sessions} t={t} />}
  </li>;
}

export function AutomationList({ t, controls, catalog, onBack, create, action, showBudget, search, changeSearch, scroll }: Props) {
  const { rows, phase } = catalog;
  const { sessions } = controls;
  const { filter, query } = search;
  const input = useRef<HTMLInputElement>(null);
  const all = useRef<HTMLButtonElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const label = (key: string) => t("automation.list." + key);
  const visible = rows.filter((item) => matches(item, sessions, filter, query, t));
  const retry = (callback: () => void) => <button type="button" className="auto-btn auto-secondary" onClick={callback}>
    <RefreshCw size={15} aria-hidden />{t("automation.retry")}</button>;
  const empty = phase === "ready" && rows.length === 0;
  return <section className="automation-list" onKeyDown={(event) => {
    if (event.key !== "Escape" || !query || event.nativeEvent.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    changeSearch({ filter, query: "" });
    input.current?.focus();
  }}>
    <header className="auto-toolbar">
      <button type="button" className="auto-btn auto-icon" aria-label={t("automation.back")} title={t("automation.back")}
        onClick={onBack}><ArrowLeft size={16} aria-hidden /></button>
      <h1>{t("automation.title")}</h1>
      <div className="grow" />
      <div className="auto-toolbar-actions">
        <button type="button" className="auto-btn auto-secondary" data-focus="generate" onClick={() => create(true)}>
          <Sparkles size={15} aria-hidden />{label("generate")}</button>
        <button type="button" ref={add} className="auto-btn auto-primary" aria-label={label("new")} title={label("new")}
          data-focus="new" onClick={() => create(false)}>
          <Plus size={16} aria-hidden /><span className="auto-full">{label("new")}</span>
          <span className="auto-short">{label("newShort")}</span>
        </button>
      </div>
    </header>
    <div ref={scroll} className="auto-list-body scrollbar-thin" tabIndex={-1}>
      <div className="auto-column">
        {phase === "loading" && <div className="auto-zero" role="status">
          <LoaderCircle size={16} aria-hidden className="auto-spinner" />{t("automation.loading")}</div>}
        {phase === "failed" && <div className="auto-zero">
          <CircleAlert size={24} aria-hidden /><strong role="alert">{t("automation.loadFailed")}</strong>
          {retry(() => {
            (input.current ?? add.current)?.focus({ preventScroll: true });
            void catalog.refresh();
          })}
        </div>}
        {empty && <div className="auto-zero">
          <Workflow size={24} aria-hidden /><strong>{t("automation.empty")}</strong><p>{label("emptyHint")}</p>
          <button type="button" className="auto-btn auto-primary" onClick={() => create(false)}>
            <Plus size={15} aria-hidden />{label("new")}</button>
        </div>}
        {rows.length > 0 && <>
          <AutomationBudgetHint t={t} />
          <div className="auto-filters">
            <div role="group" aria-label={label("filter")}>
              {filters.map((key) => <button key={key} type="button" className="auto-btn"
                ref={key === "all" ? all : undefined} aria-pressed={key === filter}
                onClick={() => changeSearch({ filter: key, query })}>
                {label(key)}<small>{key === "all" ? rows.length :
                  rows.filter((row) => row.enabled === (key === "enabled")).length}</small>
              </button>)}
            </div>
            <label>
              <Search size={14} aria-hidden />
              <input type="search" ref={input} autoComplete="off" value={query} aria-label={label("search")}
                placeholder={label("shortSearch")} onChange={(event) => changeSearch({ filter, query: event.target.value })} />
            </label>
          </div>
          {sessions.phase === "failed" && <div className="auto-row-note auto-failed" role="alert">
            {t("automation.targetsFailed")}{retry(() => {
              input.current?.focus({ preventScroll: true });
              sessions.retry();
            })}</div>}
          {sessions.phase === "loading" && <p role="status">{t("automation.loadingTargets")}</p>}
          {sessions.phase === "ready" && !sessions.targets.length && <p role="status">{t("automation.noTargets")}</p>}
          {visible.length > 0 ? <ul className="auto-tasks">
            {visible.map((item) => <Row key={item.id} item={item} t={t} catalog={catalog} controls={controls}
              action={action} showBudget={showBudget} />)}
          </ul> : <div className="auto-zero">
            <SearchX size={24} aria-hidden /><strong>{label("notFound")}</strong>
            <button type="button" className="auto-btn auto-secondary"
              onClick={() => { changeSearch({ filter: "all", query: "" }); all.current?.focus(); }}>
              {label("clearFilter")}</button>
          </div>}
        </>}
      </div>
    </div>
  </section>;
}
