import type { SessionCostEstimate, TurnCostEstimate } from "../../../../shared/ipc";

type Translate = (key: string) => string;

/** 十二位有效数字同时保留常规小数与极小金额，避免显示成 0。 */
export function formatCostAmount(amount: number): string {
  return Number(amount.toPrecision(12)).toString();
}

export function hasUnavailableUsage(turn: TurnCostEstimate): boolean {
  const { inputTokens, cachedInputTokens, outputTokens } = turn;
  return inputTokens === undefined || outputTokens === undefined
    || (cachedInputTokens !== undefined && inputTokens !== undefined && cachedInputTokens > inputTokens);
}

/** unavailable 的 DTO 不带原因码，只能按真实已保留的字段区分缺模型、缺配置与缺用量。 */
export function turnCostAmount(turn: TurnCostEstimate, unavailableReason?: "usage" | "config"): string {
  if (turn.status === "priced" && turn.amount !== undefined) return formatCostAmount(turn.amount);
  if (unavailableReason === "usage") return "cost.usageUnavailable";
  if (!turn.modelId || !turn.providerId) return "cost.modelMissing";
  if (turn.status === "unavailable") {
    if (unavailableReason === "config") return "cost.configMissing";
    return hasUnavailableUsage(turn) ? "cost.usageUnavailable" : "cost.configMissing";
  }
  if (turn.status === "unpriced") return "cost.ratesNotSet";
  return "cost.usageUnavailable";
}

export function sessionCostAmount(cost: SessionCostEstimate): string {
  if (cost.amount !== undefined) return formatCostAmount(cost.amount);
  if (cost.totalTurns === 0) return "cost.noNewCalls";
  const unavailable = cost.turns.find((turn) => turn.status === "unavailable");
  if (unavailable) return turnCostAmount(unavailable);
  return "cost.ratesNotSet";
}

export function turnUsageText(t: Translate, turn: TurnCostEstimate): string | null {
  const { inputTokens, cachedInputTokens, outputTokens } = turn;
  if (inputTokens === undefined && cachedInputTokens === undefined && outputTokens === undefined) return null;
  const known = (value: number | undefined): string => value === undefined ? "—" : String(value);
  return t("cost.usage")
    .replace("{input}", known(inputTokens))
    .replace("{cached}", known(cachedInputTokens))
    .replace("{output}", known(outputTokens));
}

export function translateCost(t: Translate, amount: string): string {
  return amount.startsWith("cost.") ? t(amount) : amount;
}

export function coveredTurnsText(t: Translate, cost: SessionCostEstimate): string {
  return t("cost.partial").replace("{priced}", String(cost.pricedTurns)).replace("{total}", String(cost.totalTurns));
}
