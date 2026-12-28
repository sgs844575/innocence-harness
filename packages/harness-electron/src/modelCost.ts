// 会话轮级费用估算：只消费持久化的完成记录与当前配置，不依赖宿主或界面。
import type { ModelInfo, ProviderProfile } from "./settings";

/** 每百万 token 的单价；0 是合法值，缺失表示未设置。 */
export interface ModelPrices {
  priceInput?: number;
  priceCachedInput?: number;
  priceOutput?: number;
}

/** 完成记录的最小结构面；与宿主 IPC 及规范消息类型保持结构兼容。 */
export interface ModelCostCompletion {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly finishReason?: string;
  /** 分步用量不完整时仍显示已知计数，但整轮不计价。 */
  readonly usageIncomplete?: boolean;
  readonly usage?: {
    readonly inputTokens?: number;
    readonly cachedInputTokens?: number;
    readonly outputTokens?: number;
  };
  readonly aborted?: boolean;
}

export interface ModelCostMessage {
  readonly id: string;
  readonly role: "user" | "assistant";
  readonly streaming?: boolean;
  readonly completion?: ModelCostCompletion;
}

export interface TurnCostEstimate {
  messageId: string;
  providerId?: string;
  modelId?: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  status: "priced" | "unpriced" | "unavailable";
  amount?: number;
  editable?: boolean;
}

export interface SessionCostEstimate {
  turns: TurnCostEstimate[];
  pricedTurns: number;
  totalTurns: number;
  amount?: number;
}

function nonempty(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validPrice(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function uniqueModel(profiles: readonly ProviderProfile[], providerId: string, modelId: string): ModelInfo | undefined {
  const matches: ModelInfo[] = [];
  for (const profile of profiles) {
    if (profile.id !== providerId) continue;
    for (const model of profile.models) {
      if (model.id === modelId) matches.push(model);
    }
  }
  return matches.length === 1 ? matches[0] : undefined;
}

function pricedAmount(
  inputTokens: number,
  cachedInputTokens: number,
  outputTokens: number,
  model: ModelInfo,
): number | undefined {
  const uncachedInputTokens = inputTokens - cachedInputTokens;
  const inputRate = uncachedInputTokens > 0 ? model.priceInput : 0;
  const cachedRate = cachedInputTokens > 0 ? model.priceCachedInput : 0;
  const outputRate = outputTokens > 0 ? model.priceOutput : 0;
  if (!validPrice(inputRate) || !validPrice(cachedRate) || !validPrice(outputRate)) return undefined;
  const amount = (
    uncachedInputTokens * inputRate
    + cachedInputTokens * cachedRate
    + outputTokens * outputRate
  ) / 1_000_000;
  return Number.isFinite(amount) ? amount : undefined;
}

interface UsageCounters {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  invalid?: true;
}

function usageCounters(usage: ModelCostCompletion["usage"]): UsageCounters {
  const input = usage?.inputTokens;
  const cached = usage?.cachedInputTokens;
  const output = usage?.outputTokens;
  const valid = (value: number | undefined) => value === undefined || tokenCount(value);
  return {
    ...(tokenCount(input) ? { inputTokens: input } : {}),
    ...(tokenCount(cached) ? { cachedInputTokens: cached } : {}),
    ...(tokenCount(output) ? { outputTokens: output } : {}),
    ...(!valid(input) || !valid(cached) || !valid(output) ? { invalid: true } : {}),
  };
}

function estimateTurn(message: ModelCostMessage, profiles: readonly ProviderProfile[]): TurnCostEstimate {
  const completion = message.completion;
  const providerId = nonempty(completion?.providerId) ? completion.providerId : undefined;
  const modelId = nonempty(completion?.modelId) ? completion.modelId : undefined;
  const usage = usageCounters(completion?.usage);
  const turn: TurnCostEstimate = {
    messageId: message.id,
    ...(providerId ? { providerId } : {}),
    ...(modelId ? { modelId } : {}),
    ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
    ...(usage.cachedInputTokens !== undefined ? { cachedInputTokens: usage.cachedInputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    status: "unavailable",
  };
  const model = providerId && modelId ? uniqueModel(profiles, providerId, modelId) : undefined;
  const incomplete = completion?.usageIncomplete !== undefined && completion.usageIncomplete !== false;
  if (incomplete || "invalid" in usage || usage.inputTokens === undefined || usage.outputTokens === undefined
    || (usage.cachedInputTokens !== undefined && usage.cachedInputTokens > usage.inputTokens)) {
    return { ...turn, status: "unavailable", ...(model ? { editable: true } : {}) };
  }
  if (!model) return { ...turn, status: "unavailable" };
  const amount = pricedAmount(usage.inputTokens, usage.cachedInputTokens ?? 0, usage.outputTokens, model);
  return amount === undefined
    ? { ...turn, status: "unpriced", editable: true }
    : { ...turn, status: "priced", amount, editable: true };
}

/**
 * 按已结束助手轮的 providerId + modelId 定位当前单价并估算会话费用。
 * inputTokens 已包含 cachedInputTokens；仅汇总可计价轮次，缺价与缺用量分别标记。
 * 进行中或没有 completion 的历史副本（例如分叉复制）不计入轮次。
 */
export function estimateSessionCost(
  messages: readonly ModelCostMessage[],
  profiles: readonly ProviderProfile[],
): SessionCostEstimate {
  const turns: TurnCostEstimate[] = [];
  let pricedTurns = 0;
  let total = 0;
  for (const message of messages) {
    if (message.role !== "assistant" || message.streaming === true || message.completion === undefined) continue;
    const turn = estimateTurn(message, profiles);
    turns.push(turn);
    total += 1;
    if (turn.status === "priced") pricedTurns += 1;
  }
  const amount = turns.reduce((sum, turn) => sum + (turn.status === "priced" ? turn.amount ?? 0 : 0), 0);
  return {
    turns,
    pricedTurns,
    totalTurns: total,
    ...(pricedTurns > 0 ? { amount } : {}),
  };
}
