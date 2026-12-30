import type { UsageMetadata } from "@innocenceharness/harness-providers";
import type { ProviderProtocol } from "./model-factory";
import { usageCacheRead } from "./cache-report";

export interface RuntimeUsage {
  raw?: unknown;
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  totalTokens: number | undefined;
  outputTokenDetails: { reasoningTokens: number | undefined };
  inputTokenDetails: { cacheReadTokens: number | undefined };
}

export function toUsageMetadata(usage: RuntimeUsage, protocol?: ProviderProtocol): UsageMetadata {
  let { inputTokens, outputTokens } = usage;
  const cachedInputTokens = usageCacheRead(usage, protocol);
  let totalTokens = usage.totalTokens;
  // 部分协议的适配器会给缺失的字段补零。只在协议边界核对字段是否存在，
  // 数值仍取标准化结果（例如输出含思考用量），原始数据不进入事件或转录。
  const raw = usage.raw;
  if (raw && typeof raw === "object") {
    const fields = raw as Record<string, unknown>;
    if (protocol === "openai" || protocol === "openai-compatible") {
      if (typeof fields.prompt_tokens !== "number") inputTokens = undefined;
      if (typeof fields.completion_tokens !== "number") outputTokens = undefined;
    } else if (protocol === "google") {
      if (typeof fields.promptTokenCount !== "number") inputTokens = undefined;
      if (typeof fields.candidatesTokenCount !== "number") outputTokens = undefined;
    } else if (protocol === "anthropic" && !(Array.isArray(fields.iterations) && fields.iterations.length)) {
      if (typeof fields.input_tokens !== "number") inputTokens = undefined;
      if (typeof fields.output_tokens !== "number" || fields.output_tokens !== outputTokens) outputTokens = undefined;
    }
    if (inputTokens === undefined || outputTokens === undefined) {
      const reported = protocol === "google" ? fields.totalTokenCount : fields.total_tokens;
      if (typeof reported === "number" && Number.isSafeInteger(reported) && reported >= 0) totalTokens = reported;
      else if (inputTokens === undefined && outputTokens === undefined && !totalTokens &&
        !usage.inputTokenDetails.cacheReadTokens && !usage.outputTokenDetails.reasoningTokens) return {};
    }
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    totalTokens: totalTokens ?? sumTokens(inputTokens, outputTokens),
    ...(usage.outputTokenDetails.reasoningTokens !== undefined
      ? { reasoningTokens: usage.outputTokenDetails.reasoningTokens }
      : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
  };
}

export function hasUsage(usage: UsageMetadata): boolean {
  return Object.values(usage).some((value) => value !== undefined);
}

/** 流式用量在计费和上层事件两处沿用同一判定，起始帧的输出不能当作终值。 */
export function toStreamUsageMetadata(
  usage: RuntimeUsage, protocol: ProviderProtocol | undefined, reported: unknown,
  reason: string, rawReason?: string, controlled = false, uncovered = false,
): UsageMetadata {
  const normalized = toUsageMetadata(usage, protocol);
  if (protocol === "anthropic" && reported === null) return {};
  // 连接提前结束也可能合成结束事件并带上中途计数。缺少服务端结束证据时输出量仍未知。
  const missingEnd = (reason === "other" || reason === "error") && !rawReason?.trim();
  if ((controlled && (uncovered || missingEnd)) || (protocol === "anthropic" && reported && missingEnd)) {
    delete normalized.outputTokens;
    if (controlled) {
      delete normalized.reasoningTokens;
      delete normalized.totalTokens;
    }
  }
  return normalized;
}

function sumTokens(inputTokens: number | undefined, outputTokens: number | undefined): number | undefined {
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return (inputTokens ?? 0) + (outputTokens ?? 0);
}
