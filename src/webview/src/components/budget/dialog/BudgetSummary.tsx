import { ChevronRight } from "lucide-react";
import type { MouseEventHandler, ReactNode } from "react";
import type { BudgetPolicy, BudgetTarget, BudgetSummary } from "../../../../../shared/budgetIpc";
import type { BudgetTranslate } from "../contracts";
import { useBudget } from "../state/BudgetProvider";
import { labels, money, type Label } from "./budgetForm";
import "./budgetFields.css";

export function PolicySummary({ t, policy }: { t: BudgetTranslate; policy: BudgetPolicy }) {
  const label = labels(t);
  const value = (n: number | null) => n === null ? label("disabled") : money(n);
  return <dl className="budget-totals">
    <dt>{label("warnLabel")}</dt><dd>{value(policy.warnAt)}</dd>
    <dt>{label("limitLabel")}</dt><dd>{value(policy.stopAt)}</dd>
  </dl>;
}

export function started(b: BudgetSummary): boolean {
  return !!(b.since || b.priced || b.unknown || b.pending || b.policy.warnAt !== null || b.policy.stopAt !== null);
}

function compact(b: BudgetSummary, label: Label): ReactNode {
  if (!started(b)) return label("disabled");
  const stop = b.policy.stopAt;
  const status = b.blocked === "limit" ? "limitNow" : b.blocked === "unknown" ? "unknown" :
    stop === null && b.policy.warnAt === null ? "disabled" : b.warned ? "warningNow" : undefined;
  return <>
    <span>{b.amount}{stop !== null && " / " + money(stop)}</span>
    {status && <span className={status !== "disabled" ? "budget-warn" : ""}>{label(status)}</span>}
  </>;
}

export function LinkedBudget({ t, target, label, extra, onClick, disabled, testId }: {
  t: BudgetTranslate; target: BudgetTarget; label: string; extra?: string;
  onClick?: MouseEventHandler<HTMLButtonElement>; disabled?: boolean; testId?: string;
}) {
  const { phase, budget, reason } = useBudget(target);
  const text = labels(t);
  const title = text("link") + " · " + label;
  const body = <>
    <span><strong>{label}</strong>{extra && <small>{extra}</small>}</span>
    <span className="budget-compact">
      {phase === "ready" && budget ? compact(budget, text) :
        text(phase === "loading" ? "loading" : reason === "missing" ? "missing" : "unavailable")}
    </span>
  </>;
  if (!onClick) return <div className="budget-linked" data-testid={testId}>{body}</div>;
  return <button type="button" className="budget-linked" onClick={onClick} data-testid={testId}
    disabled={disabled} aria-label={title} title={title} data-budget-scope={target.kind}>
    {body}<ChevronRight size={14} strokeWidth={1.5} aria-hidden />
  </button>;
}
