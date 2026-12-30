import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AutomationDefinition } from "../../../shared/automationIpc";
import { useAutomationRun } from "../state/useAutomationRun";
import { AutomationViewRun, type AutomationConfirmation } from "./AutomationViewRun";
import { AutomationList, TrialFeedback, type ListFilter, type RowAction } from "./automation/AutomationList";
import { AutomationEditor } from "./automation/editor/AutomationEditor";
import { AutomationHistory } from "./automation/history/AutomationHistory";
import { activeRun, trialIssue } from "./automation/automationListModel";
import type { AutomationViewProps } from "./automation/contracts";
import { useAutomationList } from "./automation/useAutomationList";
import { automationCheck, type AutomationBudgetSubject } from "./budget/jobs/automationBudget";
import { BudgetDialog } from "./budget/dialog/BudgetDialog";
import { useAutomationBudgetActions } from "./budget/jobs/AutomationBudgetActions";
import "./automation/automationList.css";

type Page = { view: "list" } | { view: "history"; id: string } |
  { view: "edit"; original?: AutomationDefinition; fromHistory: boolean; generate?: boolean };

const clear: ListFilter = { filter: "all", query: "" };

export function AutomationView({ t, onBack, guardRef, initialHistoryId, onNavigate, onManageModels }: AutomationViewProps) {
  const catalog = useAutomationList();
  const controls = useAutomationRun(true, t("sidebar.noProject"), catalog.settled);
  const [page, visit] = useState<Page>(() =>
    initialHistoryId ? { view: "history", id: initialHistoryId } : { view: "list" });
  const [search, filter] = useState<ListFilter>(clear);
  const [dialog, show] = useState<AutomationConfirmation>();
  const [budget, showBudget] = useState<AutomationBudgetSubject>();
  const [notice, flash] = useState<{ key: string }>();
  const root = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const offset = useRef(0);
  const focus = useRef<{ name: string; id?: string } | null>(null);
  const history = page.view === "history" ? catalog.rows.find((row) => row.id === page.id) : undefined;
  const historyBudget = useAutomationBudgetActions(t, history, controls.sessions.targets, showBudget);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => flash(undefined), 2100);
    return () => window.clearTimeout(timer);
  }, [notice]);

  function control(name: string, id?: string) {
    const candidates = root.current?.querySelectorAll<HTMLButtonElement>("button[data-focus]:enabled");
    return Array.from(candidates ?? []).find((node) => node.dataset.focus === name &&
      (!id || node.closest<HTMLElement>("[data-automation]")?.dataset.automation === id));
  }

  useLayoutEffect(() => {
    if (page.view === "history" && catalog.phase === "ready" && !history) {
      flash({ key: "gone" });
      focus.current = { name: "new" };
      visit({ view: "list" });
      return;
    }
    if (page.view !== "list" || !focus.current || !scroll.current) return;
    const { name, id } = focus.current;
    focus.current = null;
    scroll.current.scrollTop = offset.current;
    const next = control(name, id) ?? control("new");
    next?.focus({ preventScroll: true });
    next?.scrollIntoView?.({ block: "nearest" });
  }, [page, history, catalog.phase]);

  function open(action: RowAction, item: AutomationDefinition, source: HTMLElement) {
    if (dialog || budget) return;
    if (page.view === "list") offset.current = scroll.current?.scrollTop ?? 0;
    flash(undefined);
    if (action === "edit") {
      visit({ view: "edit", original: item, fromHistory: page.view === "history" });
      return;
    }
    if (action === "history") {
      visit({ view: "history", id: item.id });
      return;
    }
    if (!catalog.allowed(item)) return;
    const run = controls.runs.get(item.id);
    if (action === "toggle" && (!item.enabled || !activeRun(item, run))) {
      void catalog.mutate(item, "toggle").then((result) => {
        if (result === "applied") flash({ key: item.enabled ? "turnedOff" : "turnedOn" });
        if (document.activeElement === document.body) {
          (source.isConnected ? source : control("new"))?.focus({ preventScroll: true });
        }
      });
      return;
    }
    if (action === "trial" && trialIssue(item, controls.sessions, run)) return;
    show({
      item, opener: source, action: action === "toggle" ? "disable" : action,
      bound: controls.sessions.targets.find((row) => row.value === item.targetSessionId),
      pending: run?.status === "pending" ? run : undefined,
    });
  }

  function restore({ opener, item }: AutomationConfirmation) {
    if (!root.current || document.activeElement !== document.body) return;
    const target = opener?.isConnected && !opener.matches(":disabled") ? opener :
      control("history", item.id) ?? control("new") ?? root.current.querySelector<HTMLButtonElement>("button:enabled");
    target?.focus({ preventScroll: true });
  }

  function content() {
    if (page.view === "edit") {
      const { original, generate, fromHistory } = page;
      const stored = original && catalog.rows.find((row) => row.id === original.id && row.createdAt === original.createdAt);
      function leave(saved?: AutomationDefinition) {
        const id = saved?.id ?? original?.id;
        if (saved && catalog.saved(saved, original)) {
          filter(clear);
          flash({ key: "saved" });
        }
        if (fromHistory && id) visit({ view: "history", id });
        else {
          focus.current = { name: id ? "edit" : generate ? "generate" : "new", id };
          visit({ view: "list" });
        }
      }
      return <AutomationEditor key={original ? "edit-" + original.id : generate ? "generate" : "new"}
        t={t} item={stored ?? original} guardRef={guardRef} generate={generate} sessions={controls.sessions}
        onBack={() => leave()} onSaved={leave} />;
    }
    if (history) {
      const run = controls.runs.get(history.id);
      return <>
        <AutomationHistory t={t} item={history} sessions={controls.sessions}
          onBack={() => { focus.current = { name: "history", id: history.id }; visit({ view: "list" }); }}
          onEdit={() => open("edit", history, document.activeElement as HTMLElement)}
          onTrial={() => open("trial", history, document.activeElement as HTMLElement)}
          trialDisabled={!catalog.allowed(history) || !!trialIssue(history, controls.sessions, run)}
          onNavigate={onNavigate} />
        <div className="auto-history-feedback scrollbar-thin" tabIndex={0}>
          {catalog.phase === "failed" ? <div role="alert" className="auto-row-note auto-failed">
            {t("automation.loadFailed")}
            <button type="button" className="auto-btn auto-secondary" onClick={() => {
              root.current?.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
              void catalog.refresh(history.id);
            }}>
              {t("automation.retry")}
            </button>
          </div> : historyBudget?.notice ?? <TrialFeedback t={t} item={history} run={run} sessions={controls.sessions} />}
        </div>
      </>;
    }
    return <AutomationList t={t} onBack={onBack} catalog={catalog} controls={controls} scroll={scroll}
      search={search} changeSearch={filter} action={open} showBudget={showBudget} create={(generate) => {
        offset.current = scroll.current?.scrollTop ?? 0;
        flash(undefined);
        visit({ view: "edit", fromHistory: false, generate });
      }} />;
  }

  return <div ref={root} className="relative flex h-full min-h-0 min-w-0 flex-col"
    onClickCapture={(event) => {
      if (event.detail > 1 && event.target instanceof Element && event.target.closest("button,summary")) {
        event.preventDefault();
        event.stopPropagation();
      }
    }}
    onKeyDownCapture={(event) => {
      if (event.repeat && (event.key === "Enter" || event.key === " ") &&
          event.target instanceof Element && event.target.closest("button,summary")) event.preventDefault();
    }}>
    {content()}
    {budget && <BudgetDialog t={t} subject={budget} onClose={() => showBudget(undefined)}
      automation={automationCheck(budget, catalog, controls.sessions)}
      onMissingOpener={() => {
        if (!root.current || document.querySelector('[aria-modal="true"]')) return;
        const next = control("budget", budget.expected.id) ?? control("new") ??
          root.current.querySelector<HTMLButtonElement>(".automation-history-back:enabled");
        next?.focus({ preventScroll: true });
      }}
      onManageModels={onManageModels && (() => { showBudget(undefined); onManageModels(); })} />}
    {dialog && <AutomationViewRun dialog={dialog} t={t} catalog={catalog} controls={controls} onManageModels={onManageModels}
      close={(key) => { show(undefined); if (key) flash({ key }); }} restore={() => restore(dialog)} />}
    {notice && <div key={notice.key} className="auto-feedback" role="status">{t("automation.list." + notice.key)}</div>}
  </div>;
}
