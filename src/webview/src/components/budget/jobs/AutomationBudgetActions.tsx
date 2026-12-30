import { CircleAlert, Info, Wallet } from "lucide-react";
import type { AutomationDefinition } from "../../../../../shared/automationIpc";
import type { AutomationTarget } from "../../../state/automationTargets";
import type { BudgetTranslate } from "../contracts";
import { LinkedBudget } from "../dialog/BudgetSummary";
import { useBudget, useBudgetAvailable, useBudgetNotice } from "../state/BudgetProvider";
import { automationBlock, automationSubject, sessionSubject, type AutomationBudgetSubject } from "./automationBudget";
import "./jobs.css";

export type ShowBudget = (subject: AutomationBudgetSubject) => void;

export function AutomationBudgetHint({ t }: { t: BudgetTranslate }) {
  return useBudgetAvailable() ? <p className="auto-row-note bj-budget-hint">
    <Info size={14} aria-hidden />{t("budget.jobs.needSaved")}
  </p> : null;
}

/** 列表只订阅已有通知，在实际点开时才读取定义和所选会话。 */
export function useAutomationBudgetActions(
  t: BudgetTranslate, item: AutomationDefinition | undefined, targets: AutomationTarget[],
  open: ShowBudget, disabled = false,
) {
  const available = useBudgetAvailable();
  const notice = useBudgetNotice(item ? { kind: "automation", id: item.id } : undefined);
  if (!available || !item) return;
  const label = (key: string) => t("budget.jobs." + key);
  const block = automationBlock(item.id, notice);
  const session = targets.find((entry) => entry.value === item.targetSessionId);
  const definition = automationSubject(item, session);
  const title = label("autoBudget") + " · " + item.name;
  const related = block && targets.find((entry) => entry.value === block.source.sessionId);
  const blocked = block && automationSubject(item, related);
  const restricted = blocked && (block.target.kind === "automation" ? blocked : sessionSubject(blocked));
  return {
    control: <button type="button" data-budget-scope="automation" data-focus="budget" aria-label={title} title={title}
      aria-haspopup="dialog" className="auto-btn auto-ghost" disabled={disabled} onClick={() => open(definition)}>
      <Wallet size={14} aria-hidden />{label(notice ? "manage" : "budget")}
    </button>,
    notice: block && <div className="auto-row-note auto-warn bj-budget-gate">
      <CircleAlert size={15} aria-hidden />
      <div role="alert">
        <div>{label(block.target.kind === "automation" ? "autoBudget" : "sessionLink")} · {label(block.detail)}</div>
        {label(block.stage)}
      </div>
      {restricted && <button type="button" className="auto-btn auto-ghost" aria-haspopup="dialog"
        onClick={() => open(restricted)} disabled={disabled}>{label("view")}</button>}
    </div>,
  };
}

export function useTrialBudgets(
  t: BudgetTranslate, item: AutomationDefinition | undefined, target: AutomationTarget | undefined, open: ShowBudget,
) {
  const subject = item && automationSubject(item, target);
  const session = subject && sessionSubject(subject);
  const available = useBudgetAvailable();
  const definition = useBudget(subject?.target);
  const chat = useBudget(session?.target);
  if (!item || !subject || !available) return;
  const label = (key: string) => t("budget.jobs." + key);
  const failed = [definition, chat].filter((binding) => binding.phase === "failed" && binding.reason !== "missing");
  return {
    ready: definition.phase === "ready" && !definition.saving && !!session && chat.phase === "ready" && !chat.saving,
    submitted() {
      if (automationBlock(item.id, definition.notice)) definition.dismiss();
    },
    links: <div className="bj-group">
      <strong>{label("applicable")}</strong>
      <LinkedBudget t={t} target={subject.target} label={label("definitionShort")} onClick={() => open(subject)} />
      {session ? <LinkedBudget t={t} target={session.target} label={label("sessionLink")} extra={session.name}
        onClick={() => open(session)} /> : !item?.targetSessionId && <small>{label("chooseLater")}</small>}
      {failed.length > 0 && <div role="alert" className="auto-row-note auto-failed">
        <CircleAlert size={15} aria-hidden />{label("unavailable")}
        <button type="button" className="auto-btn auto-secondary" onClick={(event) => {
          event.currentTarget.closest(".bj-group")?.querySelector<HTMLButtonElement>("[data-budget-scope]")?.focus();
          for (const entry of failed) entry.refresh();
        }}>{label("retry")}</button>
      </div>}
      <small>{label("scopeHint")}</small>
    </div>,
  };
}
