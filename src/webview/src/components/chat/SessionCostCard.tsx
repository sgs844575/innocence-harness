import { forwardRef } from "react";
import { ArrowUpRight, Wallet } from "lucide-react";
import type { SessionCostEstimate } from "../../../../shared/ipc";
import { coveredTurnsText, sessionCostAmount, translateCost } from "./costPresentation";

type Translate = (key: string) => string;

/** 会话时间线顶部的估算卡：合计、覆盖比例、口径与独立的模型管理入口。 */
export const SessionCostCard = forwardRef<HTMLElement, {
  t: Translate;
  cost: SessionCostEstimate;
  isFork?: boolean;
  onManageModels?: () => void;
  onBudget?: () => void;
}>(function SessionCostCard({ t, cost, isFork = false, onManageModels, onBudget }, ref): React.JSX.Element {
  const amount = translateCost(t, sessionCostAmount(cost));
  const empty = cost.totalTurns === 0;
  return (
    <section
      ref={ref}
      data-testid="chat-cost-summary"
      tabIndex={-1}
      aria-label={t("cost.session")}
      className="min-w-0 break-words rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised) p-(--space-4) text-(length:--font-size-small) text-(--color-muted) focus:outline-(length:--focus-ring-width) focus:outline-offset-(--focus-ring-offset) focus:outline-(--color-accent) [@media(max-width:600px)]:p-(--space-3)"
    >
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-(--space-3) gap-y-(--space-1)">
        <strong className="flex min-w-0 max-w-full flex-wrap items-baseline gap-(--space-2) font-(--font-weight-emphasis) text-(--color-foreground-strong)">
          <span>{t("cost.session")}</span>{" "}
          <span data-testid="chat-cost-total" className="min-w-0 max-w-full break-words font-mono text-(length:--font-size-heading) leading-(--line-height-heading) tabular-nums">{amount}</span>
        </strong>
        {!empty && <span data-testid="chat-cost-coverage" className="shrink-0 font-mono text-(length:--font-size-meta) tabular-nums">{coveredTurnsText(t, cost)}</span>}
      </div>
      <p className="mt-(--space-2) leading-(--line-height-small)">{isFork && empty ? t("cost.forkHint") : t("cost.sessionHint")}</p>
      {onManageModels && (
        <button
          type="button"
          onClick={onManageModels}
          className="mt-(--space-2) inline-flex min-h-(--layout-control-height) max-w-full items-center gap-(--space-1) rounded-(--radius-control-sm) px-(--space-1) text-left text-(length:--font-size-small) text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) focus-visible:outline-(--color-accent)"
        >
          <span className="truncate">{t("cost.manageModels")}</span>
          <ArrowUpRight aria-hidden className="size-(--icon-size-xs) shrink-0" strokeWidth={1.5} />
        </button>
      )}
      {onBudget && (
        <button type="button" className="chat-budget-action mt-(--space-2)" onClick={onBudget}
          aria-haspopup="dialog" data-budget-action="" data-testid="budget-summary">
          <Wallet aria-hidden size={14} strokeWidth={1.5} />{t("budget.chat.title")}
        </button>
      )}
    </section>
  );
});

/** 输入卡状态行的窄窗费用摘要；≤600px 显示，宽窗由会话卡承担。 */
export function SessionCostStatus({ t, cost, onShowSummary }: {
  t: Translate;
  cost: SessionCostEstimate;
  onShowSummary?: () => void;
}): React.JSX.Element | null {
  if (cost.totalTurns === 0) return null;
  const total = translateCost(t, sessionCostAmount(cost));
  const summary = `${t("cost.session")} ${total} · ${cost.pricedTurns}/${cost.totalTurns}`;
  return (
    <button
      type="button"
      data-testid="chat-cost-status"
      aria-label={summary}
      title={summary}
      onClick={onShowSummary}
      className="hidden max-w-[50%] min-w-0 items-center gap-(--space-1) truncate rounded-(--radius-control-sm) px-(--space-1) text-(length:--font-size-meta) text-(--color-faint) hover:bg-(--color-hover) hover:text-(--color-foreground) [@media(max-width:600px)]:flex"
    >
      <span className="truncate">{t("cost.session")}</span>
      <span data-testid="chat-cost-status-amount" className="max-w-[55%] shrink-0 truncate font-mono tabular-nums" title={total}>{total}</span>
      <span data-testid="chat-cost-status-coverage" className="shrink-0 font-mono tabular-nums">{cost.pricedTurns}/{cost.totalTurns}</span>
    </button>
  );
}
