import type { BudgetChange, BudgetSummary, BudgetTarget } from "../../../../../shared/budgetIpc";
import type { BudgetTranslate } from "../contracts";

export interface SessionBudgetNotice {
  event: Exclude<BudgetChange["event"], "changed">;
  title: string;
  detail: string;
  manage: boolean;
}

function noticeText(
  budget: BudgetSummary | undefined, change: BudgetChange | undefined, t: BudgetTranslate,
): SessionBudgetNotice | undefined {
  if (!change || change.event === "changed") return;
  const { event, reason } = change;
  if (event === "blocked") {
    const detail = reason === "price" ? "priceBlock" : reason === "unknown" ? "unknownBlock" :
      reason === "limit" ? "limitBlock" : "check";
    // 写账失败也可能发生在收到回执之后，不将其误报为从未发出。
    return {
      event, manage: reason === "price",
      title: t(detail === "check" ? "budget.chat.unavailable" : "budget.chat.blocked"),
      detail: t("budget.chat." + detail),
    };
  }
  if (!budget) return;
  const stopped = budget.policy.stopAt !== null;
  if (event === "unknown") {
    if (budget.unknown <= budget.acknowledged) return;
    return { event, title: t("budget.chat.unknown"), detail: t(stopped ? "budget.chat.pause" : "budget.chat.missing"), manage: false };
  }
  if (event === "limit" ? budget.blocked !== "limit" : !budget.warned) return;
  const info = event === "limit" ? "limited" : stopped ? "warnStop" : "warnOnly";
  return {
    event, title: t("budget.chat." + event) + " · " + budget.amount,
    detail: t("budget.chat." + info), manage: false,
  };
}

/** 状态行只显示该会话的金额。共用预算与自动化来源由各自入口核对，不叠加。 */
export function sessionBudgetView(
  id: string, summary: BudgetSummary | undefined, event: BudgetChange | undefined, t: BudgetTranslate,
) {
  const own = (target?: BudgetTarget) => target?.kind === "session" && target.id === id;
  const budget = own(summary?.target) ? summary : undefined;
  const active = budget && (budget.policy.stopAt !== null || budget.policy.warnAt !== null);
  const amount = active ? budget.amount : undefined;
  const status = active && (budget.blocked || (budget.warned && "warning"));
  const label = [t("budget.chat.title"), amount, status && t("budget.chat." + status)].filter(Boolean).join(" · ");
  const notice = noticeText(budget, own(event?.target) ? event : undefined, t);
  return { amount, status, label, notice };
}
