import type { TurnCostEstimate } from "../../../../shared/ipc";
import { translateCost, turnCostAmount, turnUsageText } from "./costPresentation";

type Translate = (key: string) => string;

/** 助手回复下的本轮估算；编辑单价始终回传原始轮估算，不混入其他轮或设置。 */
export function TurnCostRow({ t, cost, onEditCost, unavailableReason }: {
  t: Translate;
  cost: TurnCostEstimate;
  onEditCost?: (turn: TurnCostEstimate) => void;
  unavailableReason?: "usage" | "config";
}): React.JSX.Element {
  const usage = turnUsageText(t, cost);
  return (
    <div
      data-testid={`turn-cost-${cost.messageId}`}
      className="flex min-w-0 flex-col gap-(--space-1) text-(length:--font-size-meta) leading-(--line-height-meta) text-(--color-muted)"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-(--space-3) gap-y-(--space-1)">
        {cost.modelId && (
          <code className="min-w-0 max-w-full truncate font-mono text-(length:--font-size-meta)" title={cost.modelId}>
            {cost.modelId}
          </code>
        )}
        <span className="flex min-w-0 flex-wrap items-baseline gap-(--space-2)">
          <span>{t("cost.turn")}</span>{" "}
          <strong data-testid={`turn-cost-amount-${cost.messageId}`} className="min-w-0 break-words font-mono font-(--font-weight-medium) text-(--color-foreground-strong) tabular-nums">
            {translateCost(t, turnCostAmount(cost, unavailableReason))}
          </strong>
        </span>
        {cost.editable === true && onEditCost && (
          <button
            type="button"
            onClick={() => onEditCost(cost)}
            className="min-h-(--layout-control-height) shrink-0 rounded-(--radius-control-sm) px-(--space-1) text-(length:--font-size-meta) text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) focus-visible:outline-(--color-accent)"
          >
            {t("cost.editRates")}
          </button>
        )}
      </div>
      {usage && <p className="break-words text-(--color-faint)">{usage}</p>}
    </div>
  );
}
