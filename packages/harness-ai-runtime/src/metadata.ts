import type { UsageMetadata } from "@innocenceharness/harness-providers";
import type { ProviderProtocol } from "./model-factory";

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
    ...(usage.inputTokenDetails.cacheReadTokens !== undefined
      ? { cachedInputTokens: usage.inputTokenDetails.cacheReadTokens }
      : {}),
  };
}

export function hasUsage(usage: UsageMetadata): boolean {
  return Object.values(usage).some((value) => value !== undefined);
}

function sumTokens(inputTokens: number | undefined, outputTokens: number | undefined): number | undefined {
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return (inputTokens ?? 0) + (outputTokens ?? 0);
}
