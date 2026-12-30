import { expect, it } from "vitest";
import { calibrate, cacheUsageFor, isVerifiedCache, mergeCacheUsage, type CacheUsage } from "../src";

const raw = { systemPrompt: 10, systemTools: 0, skills: 0, messages: 0, mcpTools: 0 };
const sample = (count: number, read?: number) => calibrate(raw, count, { cachedInputTokens: read }).cache;
const complete = { version: 1, reported: 1, requests: 1 } as const;

it("只有可核实的一对输入与读取才进入分母，缺报与明确零分别记录", () => {
  expect(sample(100)).toEqual({ inputTokens: 0, cachedInputTokens: 0, coverage: { ...complete, reported: 0 } });
  expect(sample(100, 0)).toEqual({ inputTokens: 100, cachedInputTokens: 0, coverage: complete });
  expect(sample(0, 0)).toEqual({ inputTokens: 0, cachedInputTokens: 0, coverage: complete });
  const both = mergeCacheUsage(sample(1000, 800), sample(200, 20));
  const partial = mergeCacheUsage(both, sample(600));
  expect(partial).toEqual({
    inputTokens: 1200, cachedInputTokens: 820, coverage: { version: 1, reported: 2, requests: 3 },
  });
  expect(mergeCacheUsage(partial, sample(200, 0))).toEqual({
    inputTokens: 1400, cachedInputTokens: 820, coverage: { version: 1, reported: 3, requests: 4 },
  });
  expect(both.coverage?.requests).toBe(2);
});

it.each([101, -1, 1.4, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1])("独立排除异常回报 %s", read => {
  const invalid = sample(100, read);
  expect(invalid).toEqual({
    inputTokens: 0, cachedInputTokens: 0, coverage: { ...complete, reported: 0, invalid: 1 },
  });
  expect(isVerifiedCache(invalid)).toBe(true);
  expect(isVerifiedCache({ ...invalid, inputTokens: 100, cachedInputTokens: read })).toBe(false);
  expect(mergeCacheUsage(invalid, sample(30, 10))).toEqual({
    inputTokens: 30, cachedInputTokens: 10, coverage: { version: 1, reported: 1, requests: 2, invalid: 1 },
  });
});

it("旧数据只标记历史缺口，后续累计无法重建总次数", () => {
  const prior = { inputTokens: 80, cachedInputTokens: 60 };
  expect(isVerifiedCache(prior)).toBe(false);
  const mixed = mergeCacheUsage(prior, sample(120, 60));
  expect(mixed).toEqual({
    inputTokens: 120, cachedInputTokens: 60, coverage: { version: 1, reported: 1, legacy: true },
  });
  expect(mergeCacheUsage(mixed, sample(30, 4))).toEqual({
    inputTokens: 150, cachedInputTokens: 64, coverage: { version: 1, reported: 2, legacy: true },
  });
  const unknown = { ...prior, coverage: { version: 1 } } as CacheUsage;
  expect(isVerifiedCache(unknown)).toBe(true);
  expect(mergeCacheUsage(unknown, mixed)).toEqual({
    inputTokens: 200, cachedInputTokens: 120, coverage: { version: 1, legacy: true },
  });
});

it("数字过大不能舍入为另一组已确认用量，次数不立依据时不推算", () => {
  const huge = sample(Number.MAX_SAFE_INTEGER, 10);
  expect(mergeCacheUsage(huge, sample(1, 0))).toEqual({
    inputTokens: Number.MAX_SAFE_INTEGER, cachedInputTokens: 10,
    coverage: { version: 1, requests: 2, reported: 1, invalid: 1 },
  });
  const many = { ...huge, coverage: { version: 1 as const, requests: Number.MAX_SAFE_INTEGER, reported: 1 } };
  expect(mergeCacheUsage(many, cacheUsageFor({ status: "missing" })).coverage?.requests).toBeUndefined();
});

it("矛盾覆盖与不可信旧回报保守处理", () => {
  for (const coverage of [undefined, null, [], { version: 2 }, { ...complete, requests: 0 },
    { ...complete, reported: 0 }, { ...complete, invalid: 1 }, { ...complete, invalid: -1 },
    { ...complete, legacy: true }, { ...complete, reported: 1.2 }, { version: 1, requests: 3 }]) {
    expect(isVerifiedCache({ inputTokens: 10, cachedInputTokens: 7, coverage })).toBe(false);
  }
});
