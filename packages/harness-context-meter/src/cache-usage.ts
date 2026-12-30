import type { CacheReport, CacheUsage } from "./types";

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** 旧版会为未返回的读取量补零。只有新口径且覆盖关系自洽的累计值才可信。 */
export function isVerifiedCache(value: unknown): value is CacheUsage & { coverage: NonNullable<CacheUsage["coverage"]> } {
  if (!value || typeof value !== "object") return false;
  const { inputTokens, cachedInputTokens, coverage } = value as CacheUsage;
  if (!count(inputTokens) || !count(cachedInputTokens) || cachedInputTokens > inputTokens ||
      !coverage || Array.isArray(coverage) || coverage.version !== 1) return false;
  const { requests, reported, invalid, legacy } = coverage;
  if (legacy !== undefined && (legacy !== true || requests !== undefined)) return false;
  if (invalid !== undefined && !count(invalid)) return false;
  if (reported === undefined) return requests === undefined;
  if (!count(reported) || (reported === 0 && inputTokens > 0)) return false;
  return requests === undefined || (count(requests) && reported <= requests && (invalid ?? 0) <= requests - reported);
}

/** 只接受同次请求的两个非负计数，写入量不属于读取。 */
export function cacheUsageFor(report: CacheReport): CacheUsage {
  if (report.status === "reported" && count(report.inputTokens) && count(report.cachedInputTokens) &&
      report.cachedInputTokens <= report.inputTokens) {
    return {
      inputTokens: report.inputTokens, cachedInputTokens: report.cachedInputTokens,
      coverage: { version: 1, requests: 1, reported: 1 },
    };
  }
  return {
    inputTokens: 0, cachedInputTokens: 0,
    coverage: { version: 1, requests: 1, reported: 0, ...(report.status !== "missing" && { invalid: 1 }) },
  };
}

export function cacheFromCounts(inputTokens?: number, cachedInputTokens?: number): CacheUsage {
  if ((inputTokens !== undefined && !count(inputTokens)) ||
      (cachedInputTokens !== undefined && !count(cachedInputTokens))) return cacheUsageFor({ status: "invalid" });
  return cacheUsageFor(inputTokens === undefined || cachedInputTokens === undefined
    ? { status: "missing" } : { status: "reported", inputTokens, cachedInputTokens });
}

function known(value?: CacheUsage) {
  if (isVerifiedCache(value)) return value;
  return {
    inputTokens: 0, cachedInputTokens: 0,
    coverage: { version: 1 as const, reported: 0, ...(value === undefined ? { requests: 0 } : { legacy: true as const }) },
  } as Required<CacheUsage>;
}

function add(a?: number, b?: number) {
  if (a === undefined || b === undefined) return;
  const sum = a + b;
  return count(sum) ? sum : undefined;
}

/** 只合并已核实的一对分子分母，无法表达的新批次整批排除。旧记录不推断历史次数。 */
export function mergeCacheUsage(previous: CacheUsage | undefined, next: CacheUsage): CacheUsage {
  const base = known(previous);
  const delta = known(next);
  const a = base.coverage, b = delta.coverage;
  const overflow = !count(base.inputTokens + delta.inputTokens);
  const legacy = a.legacy || b.legacy;
  const reported = overflow ? a.reported : add(a.reported, b.reported);
  const requests = !legacy && reported !== undefined ? add(a.requests, b.requests) : undefined;
  const invalid = add(a.invalid ?? 0, (b.invalid ?? 0) + (overflow ? b.reported ?? 0 : 0));
  return {
    inputTokens: base.inputTokens + (overflow ? 0 : delta.inputTokens),
    cachedInputTokens: base.cachedInputTokens + (overflow ? 0 : delta.cachedInputTokens),
    coverage: {
      version: 1,
      ...(legacy && { legacy: true }),
      ...(requests !== undefined && { requests }),
      ...(reported !== undefined && { reported }),
      ...(invalid && { invalid }),
    },
  };
}
