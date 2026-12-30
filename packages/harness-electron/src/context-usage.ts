import {
  isVerifiedCache, mergeCacheUsage, type CacheUsage, type ContextUsageSnapshot,
} from "@innocenceharness/harness-context-meter";
import type { TurnCompletion } from "@innocenceharness/harness-providers";
import type { HarnessEvent, Message } from "@innocenceharness/harness-session";
import type { RouteBuildContext } from "./runtime-session";

export type MeteredSnapshot = ContextUsageSnapshot & { contextWindow?: number };
type MeterEvent = Extract<HarnessEvent, { type: "contextUsage" | "cacheUsage" }>;

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** 转录只恢复允许的计量字段。覆盖关系损坏时原数字只能按旧记录展示，不能参与后续累计。 */
function decodedCache(cache: CacheUsage): CacheUsage {
  const counts = {
    inputTokens: count(cache.inputTokens) ? cache.inputTokens : 0,
    cachedInputTokens: count(cache.cachedInputTokens) ? cache.cachedInputTokens : 0,
  };
  if (!isVerifiedCache(cache)) return counts;
  const { reported, requests, invalid, legacy } = cache.coverage;
  return {
    ...counts,
    coverage: {
      version: 1,
      ...(reported !== undefined && { reported }),
      ...(requests !== undefined && { requests }),
      ...(invalid !== undefined && { invalid }),
      ...(legacy && { legacy }),
    },
  };
}

export function decodeContextUsage(raw: unknown): MeteredSnapshot | undefined {
  if (!raw || typeof raw !== "object") return;
  const { inputTokens, breakdown, cache, modelId, contextWindow, cacheOnly } = raw as Partial<MeteredSnapshot>;
  if (!count(inputTokens) || !breakdown || typeof breakdown !== "object" ||
      !cache || typeof cache !== "object" || Array.isArray(cache)) return;
  const { systemPrompt, skills, systemTools, mcpTools, messages, other } = breakdown;
  const parts = { systemPrompt, skills, systemTools, mcpTools, messages, other };
  const values = Object.values(parts);
  if (!values.every(count) || values.reduce((sum, part) => sum + part, 0) !== inputTokens) return;
  if (cacheOnly !== undefined &&
      (cacheOnly !== true || inputTokens !== 0 || modelId !== undefined || contextWindow !== undefined)) return;
  return {
    inputTokens, breakdown: parts, cache: decodedCache(cache),
    ...(cacheOnly && { cacheOnly }),
    ...(typeof modelId === "string" && { modelId }),
    ...(count(contextWindow) && contextWindow > 0 && { contextWindow }),
  };
}

/** 历史缺口只能由真实回复或调用证据建立。空白占位和派发前的诊断均不算。 */
export function hasRequestEvidence(messages: readonly Message[], done?: TurnCompletion) {
  if (done?.usage || done?.responseId?.trim()) return true;
  const stopped = done?.aborted || done?.finishReason === "error" || done?.finishReason === "aborted";
  return messages.some(m => m.role === "assistant" && m.parts.some(part => {
    if (part.type === "toolCall") return true;
    if (part.type === "thinking" || (part.type === "text" && !stopped)) {
      return typeof part.text === "string" && part.text.trim().length > 0;
    }
    return false;
  }));
}

export function cacheWithoutCapacity(cache: CacheUsage): MeteredSnapshot {
  return {
    cacheOnly: true, inputTokens: 0,
    breakdown: { systemPrompt: 0, skills: 0, systemTools: 0, mcpTools: 0, messages: 0, other: 0 },
    cache,
  };
}

/** 每步只有一种增量。覆盖数始终更新，容量仅在拿到本步真实输入时替换。 */
export function accumulateContextUsage(
  base: MeteredSnapshot | CacheUsage | undefined,
  event: MeterEvent,
  meter?: RouteBuildContext["meter"],
): MeteredSnapshot {
  const previous = base && "cache" in base ? base.cache : base;
  const cache = mergeCacheUsage(previous, event.type === "cacheUsage" ? event.cache : event.snapshot.cache);
  if (event.type === "cacheUsage") {
    if (base && "cache" in base) return { ...base, breakdown: { ...base.breakdown }, cache };
    // 首次派发尚无容量。只给持久化及后续累计使用，查询与广播不展示此占位。
    return cacheWithoutCapacity(cache);
  }
  const { snapshot, providerId } = event;
  const sameModel = meter && meter.modelId === snapshot.modelId && (meter.providerId === providerId || meter.unambiguous);
  const contextWindow = event.contextWindow ?? (sameModel ? meter.window : undefined);
  return {
    inputTokens: snapshot.inputTokens, breakdown: { ...snapshot.breakdown }, cache,
    ...(snapshot.modelId !== undefined && { modelId: snapshot.modelId }),
    ...(contextWindow !== undefined && { contextWindow }),
  };
}
