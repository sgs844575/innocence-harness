import type { SessionCostEstimate, TurnCostEstimate } from "../../../../shared/ipc";
import type { ChatStreamMessage } from "../../state/chatStream";

type Translate = (key: string) => string;

/** 旧记录可能把工具说明、调用和终答合在一起，只有最后一次工具之后的正文才是终答。 */
function hasFinalText(message: ChatStreamMessage): boolean {
  if (message.streamFailed || message.id === "msg_corrupt_notice") return false;
  for (let i = message.parts.length - 1; i >= 0; i--) {
    const part = message.parts[i]!;
    if (part.type === "toolCall" || part.type === "toolResult") return false;
    if (part.type === "text" && part.text.trim()) return true;
  }
  return false;
}

// 同一条无计量的旧消息在新增量到来时仍指向原占位。弱键不延长历史消息的生命期。
const missingUsage = new WeakMap<ChatStreamMessage, TurnCostEstimate>();
function unknownTurn(message: ChatStreamMessage): TurnCostEstimate {
  let estimate = missingUsage.get(message);
  if (!estimate) {
    estimate = { messageId: message.id, status: "unavailable", editable: false };
    missingUsage.set(message, estimate);
  }
  return estimate;
}

/** 时间线和两处摘要共用覆盖口径。补充行只影响覆盖分母，金额和计价依据仍取自宿主。 */
export function projectChatCost(messages: readonly ChatStreamMessage[], cost: SessionCostEstimate | undefined, isFork: boolean) {
  const byMessage = new Map<string, { cost: TurnCostEstimate; unavailableReason?: "usage" }>(
    cost?.turns.map((turn) => [turn.messageId, { cost: turn }]),
  );
  let summary = messages.length && cost && (cost.totalTurns > 0 || isFork) ? cost : undefined;
  if (cost && !isFork) {
    const known = byMessage.size;
    for (const message of messages) {
      if (message.role !== "assistant" || message.streaming || message.completion || byMessage.has(message.id)) continue;
      if (!hasFinalText(message)) continue;
      byMessage.set(message.id, {
        cost: unknownTurn(message),
        unavailableReason: "usage",
      });
    }
    const extra = byMessage.size - known;
    // 新轮已完成但费用还没刷新时，不能用旧的空估算断言整段历史均无用量。
    if (extra && (summary || !messages.some((m) => m.role === "assistant" && m.completion))) {
      summary = { ...cost, totalTurns: cost.totalTurns + extra };
    }
  }
  return { byMessage, summary };
}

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
  if (cost.turns.length === 0) return "cost.usageUnavailable";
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
