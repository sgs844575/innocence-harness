import { expect, it } from "vitest";
import { createT } from "../../lib/i18n";
import { cacheReadout } from "./cacheReadout";

const t = createT("en-US");
const complete = { version: 1, reported: 2, requests: 2 };
const chat = { inputTokens: 1200, cachedInputTokens: 820, coverage: complete };

it.each([
  [0, 100, "0.0%"], [1, 5000, "<0.1%"], [1, 1000, "0.1%"],
  [820, 1200, "68.3%"], [820, 1400, "58.6%"], [9999, 10000, ">99.9%"],
  [10, 10, "100.0%"], [1, Number.MAX_SAFE_INTEGER, "<0.1%"],
  [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER, ">99.9%"],
] as const)("可靠缓存读取 %s / %s 显示 %s", (cachedInputTokens, inputTokens, ratio) => {
  expect(cacheReadout({ inputTokens, cachedInputTokens, coverage: complete }, t).ratio).toEqual(ratio);
});

it("显示可信分子、分母的精确分组计数，覆盖次数未知时不编造总数", () => {
  const result = cacheReadout({
    inputTokens: Number.MAX_SAFE_INTEGER, cachedInputTokens: 111_112_230, coverage: { version: 1 },
  }, t);
  expect(result.input).toBe("9,007,199,254,740,991");
  expect(result.read).toBe("111,112,230");
  expect(result.coverage).toBeUndefined();
  expect(result.notes).toContain("Coverage is unknown. Only verified usage is included.");
});

it("非法与缺报请求分别解释，只保留其余可靠请求", () => {
  const result = cacheReadout({ ...chat, coverage: { ...complete, requests: 5, invalid: 2 } }, t);
  expect(result.ratio).toBe("68.3%");
  expect(result.coverage).toBe("2 of 5 requests covered");
  expect(result.notes).toEqual(["Based on complete reports only.", "2 invalid cache reports were excluded."]);
  const excluded = cacheReadout({
    inputTokens: 0, cachedInputTokens: 0, coverage: { version: 1, requests: 1, reported: 0, invalid: 1 },
  }, t);
  expect(excluded.ratio).toBe("—");
  expect(excluded.input).toBeUndefined();
  expect(excluded.read).toBeUndefined();
  expect(excluded.notes).toEqual(["One invalid cache report was excluded."]);
});

it("只有旧记录时不信赖历史上任何比例或缺报补出的零", () => {
  expect(cacheReadout({ ...chat, coverage: undefined }, t).notes)
    .toEqual(["Older records lack the data to verify cache reads or coverage."]);
  for (const cachedInputTokens of [80, 0]) {
    const result = cacheReadout({ inputTokens: 100, cachedInputTokens }, t);
    expect(result.ratio).toBe("—");
    expect(result.notes).toEqual(["Older records lack the data to verify cache reads or coverage."]);
    expect(result.input).toBeUndefined();
    expect(result.read).toBeUndefined();
  }
});

it("新旧并存时仅显示后续可靠记录，不推断历史总量", () => {
  const result = cacheReadout({ ...chat, coverage: { version: 1, reported: 1, legacy: true } }, t);
  expect(result.ratio).toBe("68.3%");
  expect(result.coverage).toBeUndefined();
  expect(result.notes).toEqual(["Only one verified request is included. The historical total is unknown."]);
  const noReports = cacheReadout({
    inputTokens: 0, cachedInputTokens: 0, coverage: { version: 1, reported: 0, legacy: true },
  }, t);
  expect(noReports.ratio).toBe("—");
  expect(noReports.input).toBeUndefined();
  expect(noReports.coverage).toBeUndefined();
});

it("没有请求的快照不报告输入或缓存确定为零", () => {
  const empty = cacheReadout({
    inputTokens: 0, cachedInputTokens: 0, coverage: { version: 1, reported: 0, requests: 0 },
  }, t);
  expect(empty.ratio).toBe("—");
  expect(empty.input).toBeUndefined();
  expect(empty.read).toBeUndefined();
  expect(empty.notes).toContain("No verified requests yet.");
});

it("未核实的版本、负数、小数、溢出和矛盾计数不能得到确定比例", () => {
  const malformed: unknown[] = [
    null, undefined, {}, { ...chat, coverage: null }, { ...chat, coverage: { version: 2 } },
    { ...chat, coverage: { ...complete, reported: 0 } }, { ...chat, coverage: { ...complete, invalid: 1 } },
    { ...chat, coverage: { ...complete, legacy: true } }, { ...chat, coverage: { ...complete, requests: 1 } },
    { ...chat, cachedInputTokens: 1201 },
  ];
  for (const n of [-1, NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    malformed.push({ ...chat, inputTokens: n }, { ...chat, cachedInputTokens: n },
      { ...chat, coverage: { ...complete, requests: n } });
  }
  for (const item of malformed) {
    const result = cacheReadout(item, t);
    expect(result.ratio).toBe("—");
    expect(result.input).toBeUndefined();
    expect(result.read).toBeUndefined();
    expect(result.coverage).toBeUndefined();
    expect(result.notes.length).toBeGreaterThan(0);
  }
});
