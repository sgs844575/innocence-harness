import { describe, expect, it } from "vitest";
import { cacheReport } from "../src/cache-report";
import type { ProviderProtocol } from "../src/model-factory";
import { toUsageMetadata, type RuntimeUsage } from "../src/metadata";

function usage(inputTokens: number | undefined, cacheReadTokens: number | undefined, raw?: unknown): RuntimeUsage {
  return {
    inputTokens, inputTokenDetails: { cacheReadTokens }, raw,
    outputTokens: 20, outputTokenDetails: { reasoningTokens: 2 }, totalTokens: undefined,
  };
}

const protocols: [ProviderProtocol, object, object][] = [
  ["openai", { prompt_tokens: 100, completion_tokens: 20 }, { prompt_tokens_details: { cached_tokens: 0 } }],
  ["openai-compatible", { prompt_tokens: 100, completion_tokens: 20 }, { prompt_tokens_details: { cached_tokens: 0 } }],
  ["responses", { input_tokens: 100, output_tokens: 20 }, { input_tokens_details: { cached_tokens: 0 } }],
  ["google", { promptTokenCount: 100, candidatesTokenCount: 18 }, { cachedContentTokenCount: 0 }],
  ["anthropic", { input_tokens: 75, cache_creation_input_tokens: 25, output_tokens: 20 }, { cache_read_input_tokens: 0 }],
];

describe.each(protocols)("%s 原始缓存计量", (protocol, raw, zero) => {
  it("缺少读取回报时不把适配器补零带入用量，显式零仍保留", () => {
    const counts = { inputTokens: 100, outputTokens: 20, totalTokens: 120, reasoningTokens: 2 };
    expect(toUsageMetadata(usage(100, 0, raw), protocol)).toStrictEqual(counts);
    expect(toUsageMetadata(usage(100, 0, { ...raw, ...zero }), protocol)).toStrictEqual({ ...counts, cachedInputTokens: 0 });
  });

  it("生产协议要求原始输入与读取证据，缺报、明确零、非法值互不混淆", () => {
    const actual = { ...raw, ...zero };
    expect(cacheReport(usage(100, 0, raw), protocol)).toEqual({ status: "missing" });
    expect(cacheReport(usage(100, 0), protocol)).toEqual({ status: "missing" });
    expect(cacheReport(usage(100, 4), protocol)).toEqual({ status: "missing" });
    expect(cacheReport(usage(100, 0, actual), protocol)).toEqual({ status: "reported", inputTokens: 100, cachedInputTokens: 0 });
    expect(cacheReport(usage(100, 0, zero), protocol)).toEqual({ status: "missing" });
    expect(cacheReport(usage(100, 2, actual), protocol)).toEqual({ status: "invalid" });
    expect(cacheReport(usage(101, 0, actual), protocol)).toEqual({ status: "invalid" });
  });

  it("截流、错误或覆盖不全的中途计数不能充当终态证据", () => {
    const result = usage(100, 0, { ...raw, ...zero });
    const end = { reported: result.raw, reason: "stop", uncovered: false };
    for (const stream of [
      { ...end, reason: "other" }, { ...end, reason: "error" }, { ...end, uncovered: true },
    ]) expect(cacheReport(result, protocol, stream)).toEqual({ status: "missing" });
    expect(cacheReport(result, protocol, { ...end, reason: "length", rawReason: "length" }))
      .toEqual({ status: "reported", inputTokens: 100, cachedInputTokens: 0 });
  });
});

it("无协议的自定义调用沿用明确数字，包括零输入与零命中", () => {
  expect(cacheReport(usage(0, 0))).toEqual({ status: "reported", inputTokens: 0, cachedInputTokens: 0 });
  expect(cacheReport(usage(3, 1))).toEqual({ status: "reported", inputTokens: 3, cachedInputTokens: 1 });
  expect(cacheReport(usage(3, undefined))).toEqual({ status: "missing" });
  expect(cacheReport(usage(undefined, 0))).toEqual({ status: "missing" });
  expect(toUsageMetadata(usage(3, 0)).cachedInputTokens).toBe(0);
});

it.each([-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])("不接受非法输入、读或写 %#", bad => {
  expect(cacheReport(usage(100, bad))).toEqual({ status: "invalid" });
  expect(cacheReport(usage(bad, 0))).toEqual({ status: "invalid" });
  expect(cacheReport(usage(100, bad, { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: bad } }), "openai"))
    .toEqual({ status: "invalid" });
  expect(cacheReport(usage(100, 1, { input_tokens: 99 - bad, cache_read_input_tokens: 1, cache_creation_input_tokens: bad }),
    "anthropic")).toEqual({ status: "invalid" });
});

it("异常读取不能洗成可计费的未知或零，对照原预算仍可检测超出输入", () => {
  const evidence = usage(100, 160, { input_tokens: 100, input_tokens_details: { cached_tokens: 160 } });
  expect(cacheReport(evidence, "responses")).toEqual({ status: "invalid" });
  expect(toUsageMetadata(evidence, "responses")).toMatchObject({ inputTokens: 100, cachedInputTokens: 160 });
});

it("拒绝非数值回报，不从额外字段、继承字段或缓存写入推断读取", () => {
  const valid = { prompt_tokens: 120, prompt_tokens_details: { cached_tokens: 20 } };
  for (const cached_tokens of ["20", true, {}, []]) {
    const raw = { ...valid, prompt_tokens_details: { cached_tokens } };
    expect(cacheReport(usage(120, 20, raw), "openai")).toEqual({ status: "invalid" });
  }
  expect(cacheReport(usage(120, 20, Object.create(valid)), "openai")).toEqual({ status: "missing" });
  expect(cacheReport(usage(120, 0, { input_tokens: 100, cache_creation_input_tokens: 20 }), "anthropic"))
    .toEqual({ status: "missing" });
});

it("无报告的消息流会合成全零原始字段，分段报告按迭代总量和缓存读写还原输入", () => {
  const empty = usage(0, 0, { input_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, iterations: null });
  expect(cacheReport(empty, "anthropic", { reported: null, reason: "stop", uncovered: false })).toEqual({ status: "missing" });
  const raw = {
    iterations: [{ type: "compaction", input_tokens: 40 }, { type: "message", input_tokens: 30 }],
    cache_read_input_tokens: 20, cache_creation_input_tokens: 10,
  };
  expect(cacheReport(usage(100, 20, raw), "anthropic")).toEqual({ status: "reported", inputTokens: 100, cachedInputTokens: 20 });
  expect(cacheReport(usage(100, 20, { ...raw, iterations: [{ input_tokens: -5 }, { input_tokens: 75 }] }), "anthropic"))
    .toEqual({ status: "invalid" });
  expect(cacheReport(usage(100, 20, { ...raw, iterations: [{ input_tokens: Number.MAX_SAFE_INTEGER }] }), "anthropic"))
    .toEqual({ status: "invalid" });
});

it.each([
  { total_tokens: 1024 },
  { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: null } },
  { prompt_tokens: null, prompt_tokens_details: { cached_tokens: 40 } },
])("仅总量、空读取或空输入不能推定缺失项 %#", raw => {
  expect(cacheReport(usage(100, 0, raw), "openai")).toEqual({ status: "missing" });
});
