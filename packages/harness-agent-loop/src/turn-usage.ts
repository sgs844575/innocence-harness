import { cacheFromCounts, cacheUsageFor, mergeCacheUsage, type CacheReport, type CacheUsage } from "@innocenceharness/harness-context-meter";
import type { TurnCompletion, TurnMetadata, UsageMetadata } from "@innocenceharness/harness-providers";

export interface StepUsage {
  cache?: CacheUsage;
  onCacheReport: (report: CacheReport) => void;
  reported?: UsageMetadata;
  metadata?: TurnMetadata;
}

const counters = ["inputTokens", "outputTokens", "totalTokens", "reasoningTokens", "cachedInputTokens"] as const;

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function hasIdentity(metadata?: TurnMetadata): metadata is TurnMetadata {
  return typeof metadata?.providerId === "string" && metadata.providerId.trim().length > 0
    && typeof metadata.modelId === "string" && metadata.modelId.trim().length > 0;
}

/** 每次发起请求即登记。未到达完成事件的请求也占一步，不能被其他步骤的用量补齐。 */
export class TurnUsage {
  private readonly steps: StepUsage[] = [];
  private counted = 0;

  beginStep(): StepUsage {
    const step: StepUsage = {
      onCacheReport(report) { step.cache = mergeCacheUsage(step.cache, cacheUsageFor(report)); },
    };
    this.steps.push(step);
    return step;
  }

  /** 主请求及本步实际发生的摘要、重试。先发的用量与末帧不能各算一次。 */
  takeCache(): CacheUsage | undefined {
    let cache: CacheUsage | undefined;
    while (this.counted < this.steps.length) {
      const step = this.steps[this.counted++]!;
      if (step.cache) cache = mergeCacheUsage(cache, step.cache);
      else if (step.metadata || step.reported) {
        // 未提供逐次观察端口的旧调用方，最多接受最终单个回报，不拼接不同帧的数字。
        const usage = step.metadata?.usage;
        cache = mergeCacheUsage(cache, cacheFromCounts(usage?.inputTokens, usage?.cachedInputTokens));
      }
    }
    return cache;
  }

  summary(primary?: TurnMetadata): Pick<TurnCompletion, "providerId" | "modelId" | "usage" | "usageIncomplete"> {
    const usage: UsageMetadata = {};
    let identity: TurnMetadata | undefined;
    let incomplete = false;
    let reportedNumber = false;
    for (const step of this.steps) {
      const { metadata } = step;
      if (!hasIdentity(metadata)) {
        incomplete = true;
      } else {
        identity ??= metadata;
        if (identity.providerId !== metadata.providerId || identity.modelId !== metadata.modelId) incomplete = true;
      }

      // 同一请求可先报告用量再发完成事件，二者不重复累加。只有完成记录能确认整步用量。
      const counts = { ...step.reported, ...metadata?.usage };
      const { inputTokens: input, cachedInputTokens: cached } = counts;
      const invalidCache = cached !== undefined && (!tokenCount(cached) || (tokenCount(input) && cached > input));
      if (!tokenCount(metadata?.usage?.inputTokens) || !tokenCount(metadata?.usage?.outputTokens) || invalidCache) {
        incomplete = true;
      }
      for (const key of counters) {
        const value = counts[key];
        if (typeof value === "number") reportedNumber = true;
        if (!tokenCount(value) || (key === "cachedInputTokens" && invalidCache)) continue;
        const sum = (usage[key] ?? 0) + value;
        if (Number.isSafeInteger(sum)) usage[key] = sum;
        else if (key !== "totalTokens" && key !== "reasoningTokens") incomplete = true;
      }
    }
    // 主请求未发出时，摘要也可能已计费。仅沿用同一步的完整计量身份。
    const source = hasIdentity(primary) ? primary : reportedNumber ? identity : undefined;
    return {
      ...(source ? { providerId: source.providerId, modelId: source.modelId } : {}),
      ...(Object.keys(usage).length ? { usage } : {}),
      ...(reportedNumber && incomplete ? { usageIncomplete: true } : {}),
    };
  }
}
