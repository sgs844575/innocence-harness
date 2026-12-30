import * as Dialog from "@radix-ui/react-dialog";
import { ChevronDown, CircleAlert, CircleStop, ListChecks, LoaderCircle, Play, Trash2, TriangleAlert, X } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { activeAutomationRunId, type AutomationDefinition } from "../../../shared/automationIpc";
import type { AutomationTarget } from "../state/automationTargets";
import type { AutomationControls, AutomationRunState } from "../state/useAutomationRun";
import { activeRun, runCount, sameVersion, trialIssue } from "./automation/automationListModel";
import type { AutomationTranslate } from "./automation/contracts";
import { AutomationDetails } from "./automation/editor/AutomationDetails";
import { loopPace } from "./automation/editor/EditorFields";
import { labels } from "./automation/editor/editorText";
import { useAutomationDestination } from "./automation/useAutomationDestination";
import type { AutomationListState } from "./automation/useAutomationList";
import { automationCheck, type AutomationBudgetSubject } from "./budget/jobs/automationBudget";
import { BudgetDialog } from "./budget/dialog/BudgetDialog";
import { useTrialBudgets } from "./budget/jobs/AutomationBudgetActions";
import { Select } from "./ui/Select";
import "./automation/automationConfirm.css";

export interface AutomationConfirmation {
  action: "trial" | "disable" | "delete";
  item: AutomationDefinition;
  bound?: AutomationTarget;
  pending?: AutomationRunState;
  opener: HTMLElement | null;
}

interface Props {
  dialog: AutomationConfirmation;
  t: AutomationTranslate;
  catalog: AutomationListState;
  controls: AutomationControls;
  close: (notice?: string) => void;
  restore: () => void;
  onManageModels?: () => void;
}

export function AutomationViewRun({ dialog, t, catalog, controls, close, restore, onManageModels }: Props) {
  const { action, item, bound } = dialog;
  const { sessions, runs } = controls;
  const current = catalog.rows.find((row) => row.id === item.id);
  const trial = action === "trial";
  const deleting = action === "delete";
  const select = trial && item.targetSessionId === undefined;
  const [selected, choose] = useState<AutomationTarget>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const submitted = useRef(false);
  const content = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const picker = useRef<HTMLDivElement>(null);
  const [budget, showBudget] = useState<AutomationBudgetSubject>();
  const origin = useRef<{ scope: string; scroll: number; expanded: boolean } | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const details = useRef<HTMLDetailsElement>(null);
  const chosen = select ? selected : bound;
  const target = chosen && sessions.targets.find((row) =>
    row.value === chosen.value && row.generation === chosen.generation);
  const gone = !!chosen && !target;
  const [lost, setLost] = useState(false);
  const local = runs.get(item.id);
  const stale = !current || !sameVersion(item, current) || item.latestRun?.id !== current.latestRun?.id ||
    activeAutomationRunId(item) !== activeAutomationRunId(current) ||
    (local?.status === "pending" && local !== dialog.pending) ||
    (trial && (item.runCount ?? 0) !== (current.runCount ?? 0));
  const issue = stale ? "automation.list.reloadOld" :
    catalog.phase === "failed" ? "automation.loadFailed" :
    trial && current ? trialIssue(current, sessions, runs.get(item.id)) ??
      (lost || gone ? select ? "automation.list.checkTarget" : "automation.list.targetReason" : undefined)
      : undefined;
  const { phase, destination, retry } = useAutomationDestination(trial && !issue ? target : undefined);
  const budgets = useTrialBudgets(t, trial && !stale ? item : undefined,
    !issue && phase === "ready" ? target : undefined, (subject) => {
      origin.current = { scope: subject.target.kind, scroll: body.current?.scrollTop ?? 0, expanded: !!details.current?.open };
      showBudget(subject);
    });
  const waiting = catalog.refreshing.has(item.id);
  const disabled = busy || waiting || catalog.phase !== "ready" || !!issue ||
    (trial && (!target || phase !== "ready" || budgets?.ready === false));
  const label = (key: string) => t("automation.list." + key);
  const Icon = trial ? Play : deleting ? Trash2 : CircleStop;
  const inFlight = activeRun(current ?? item, runs.get(item.id));
  const fields: [string, string][] = [];
  if (item.loop) {
    fields.push(["loop", item.loop.loopFile]);
    if (item.loop.pacing) fields.push(["pace", loopPace(item.loop, labels(t))]);
  }

  useLayoutEffect(() => {
    if (select && gone) {
      choose(undefined);
      setLost(true);
    }
  }, [select, gone]);

  useLayoutEffect(() => {
    if (busy) content.current?.focus({ preventScroll: true });
    else if (failed || issue) cancel.current?.focus({ preventScroll: true });
  }, [busy, failed, issue]);

  function focusBudget() {
    const back = origin.current;
    if (!back || !body.current) return;
    if (details.current) details.current.open = back.expanded;
    body.current.scrollTop = back.scroll;
    const control = body.current.querySelector<HTMLButtonElement>('[data-budget-scope="' + back.scope + '"]');
    (control ?? cancel.current)?.focus({ preventScroll: true });
    if (control || phase !== "checking" || issue) origin.current = null;
  }

  useLayoutEffect(() => {
    if (!budget && origin.current && phase !== "checking" && document.activeElement === cancel.current) focusBudget();
  }, [budget, phase]);

  async function confirm() {
    if (disabled || submitted.current || !catalog.allowed(item)) return;
    submitted.current = true;
    if (trial) {
      if (target && controls.start(item, target, destination)) {
        budgets?.submitted();
        close("ran");
      }
      else {
        submitted.current = false;
        setLost(true);
      }
      return;
    }
    setBusy(true);
    setFailed(false);
    const result = await catalog.mutate(item, deleting ? "delete" : "toggle");
    if (result === "failed") {
      submitted.current = false;
      setBusy(false);
      setFailed(true);
    } else close(result === "superseded" ? undefined : deleting ? "deleted" : "turnedOff");
  }

  if (budget) return <BudgetDialog t={t} subject={budget} automation={automationCheck(budget, catalog, sessions)} onClose={() => {
    showBudget(undefined);
    retry();
  }} onManageModels={onManageModels && (() => { close(); onManageModels(); })} />;

  return <Dialog.Root open onOpenChange={(open) => { if (!open && !submitted.current) close(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-50 bg-(--color-markdown-table-backdrop)"
        onMouseDown={(event) => event.preventDefault()} />
      <Dialog.Content ref={content} aria-modal="true" aria-busy={busy}
        data-budget-dialog={trial ? "" : undefined}
        className={"automation-confirm" + (trial ? " automation-confirm-wide" : "")}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (origin.current) return focusBudget();
          (picker.current?.querySelector<HTMLButtonElement>("button:enabled") ?? cancel.current)?.focus();
        }}
        onCloseAutoFocus={(event) => { event.preventDefault(); if (!origin.current) restore(); }}
        onInteractOutside={(event) => event.preventDefault()}
        onEscapeKeyDown={(event) => {
          if (busy || event.isComposing || event.keyCode === 229) event.preventDefault();
        }}
      >
        <header>
          <Icon size={18} aria-hidden />
          <Dialog.Title>{label(trial ? "runTitle" : deleting ? "removeTitle" : "stopTitle")}</Dialog.Title>
          <Dialog.Close className="auto-btn auto-icon" disabled={busy} aria-label={label("close")} title={label("close")}>
            <X size={16} aria-hidden />
          </Dialog.Close>
        </header>
        <div ref={body} className="automation-confirm-body scrollbar-thin" tabIndex={busy ? -1 : 0}>
          {trial ? <>
            <div className="automation-trial-name"><strong>{item.name}</strong><small>{label("onlySaved")}</small></div>
            {select && <div ref={picker} className="automation-trial-select">
              <strong>{label("picked")}</strong>
              <Select fullWidth keyboardNavigation ariaLabel={label("picked") + " · " + item.name}
                options={sessions.targets} value={target?.value ?? t("automation.chooseTarget")}
                disabled={sessions.phase !== "ready" || !sessions.targets.length || stale}
                onChange={(id) => {
                  choose(sessions.targets.find((row) => row.value === id));
                  setLost(false);
                }} />
            </div>}
            <dl className="automation-trial-meta">
              {!select && <>
                <dt>{t("automation.boundTarget")}</dt>
                <dd title={target?.value}>{target ? [
                  !destination && phase === "ready" && !issue && (target.path || t("sidebar.noProject")),
                  target.shortId, target.chatName,
                ].filter(Boolean).join(" · ") : label("unavailable")}</dd>
              </>}
              {destination && <>
                <dt>{label("workspace")}</dt>
                <dd><code>{destination.workspaceRoot}</code></dd>
                {destination.taskId && <>
                  <dt>{label("taskRoute")}</dt>
                  <dd><code>{destination.taskId} / {destination.routeId}</code></dd>
                </>}
              </>}
              <dt>{label("origin")}</dt>
              <dd>{label("manual")} · {label("initialRun")}</dd>
              <dt>{label("limit")}</dt>
              <dd>{runCount(item, t)}{item.maxRuns === undefined && " · " + label("unlimited")}</dd>
            </dl>
            {phase === "checking" && <div className="auto-writing" role="status">
              <LoaderCircle size={15} className="auto-spinner" aria-hidden />{label("checkingDestination")}
            </div>}
            {phase === "failed" && <div className="auto-row-note auto-failed" role="alert">
              <CircleAlert size={15} aria-hidden />{label("destinationFailure")}
              <button type="button" className="auto-btn auto-secondary" onClick={() => {
                cancel.current?.focus({ preventScroll: true });
                retry();
              }}>{t("automation.retry")}</button>
            </div>}
            {budgets?.links}
            <Dialog.Description className="automation-trial-warning">
              <TriangleAlert size={16} aria-hidden />{label("trialWarning")}
            </Dialog.Description>
            <small>{budgets ? t("budget.jobs.runGate") : label("trialCount")}</small>
            <details ref={details}>
              <summary><ListChecks size={16} aria-hidden />{label("preview")}<ChevronDown size={15} aria-hidden /></summary>
              <AutomationDetails t={t} candidate={item.candidate} fields={fields} />
            </details>
          </> : <>
            <strong>{item.name}</strong>
            <Dialog.Description>{label(deleting ? "removeHint" : "stopHint")}</Dialog.Description>
            {deleting && inFlight && <small>{label("stopHint")}</small>}
          </>}
        </div>
        {!busy && (issue || failed) && <div className="automation-confirm-error" role="alert">
          <CircleAlert size={16} aria-hidden />{issue ? t(issue) : label(deleting ? "deleteError" : "toggleError")}
        </div>}
        <footer>
          <Dialog.Close ref={cancel} className="auto-btn auto-secondary" disabled={busy}>{label("cancel")}</Dialog.Close>
          <button type="button" className={"auto-btn " + (trial ? "auto-primary" : "auto-critical")}
            aria-busy={busy} disabled={disabled} onClick={() => void confirm()}>
            {busy ? <><LoaderCircle size={15} aria-hidden className="auto-spinner" />
              <span role="status">{t(deleting ? "automation.deleting" : "automation.saving")}</span></> :
              trial ? label("runOnce") : deleting ? t("automation.delete") : label("disable")}
          </button>
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
