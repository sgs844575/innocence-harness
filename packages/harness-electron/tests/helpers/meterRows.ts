import { expect } from "vitest";

/** 旧提供方每次派发缺报。逐条验证独立计量行，保留原有正文行和增量顺序断言。 */
export function checkMissingMeterRows<T extends Record<string, unknown>>(
  all: T[], requests: number, mode: "plain" | "tools" | "repair" = "plain",
): T[] {
  const meters = all.filter(row => row.type === "context-usage");
  expect(meters).toEqual(Array.from({ length: requests }, (_, index) => ({
    type: "context-usage", at: expect.any(String), snapshot: {
      inputTokens: 0, cacheOnly: true,
      breakdown: { systemPrompt: 0, skills: 0, systemTools: 0, mcpTools: 0, messages: 0, other: 0 },
      cache: { inputTokens: 0, cachedInputTokens: 0, coverage: { version: 1, reported: 0, requests: index + 1 } },
    },
  })));
  if (mode === "plain") {
    expect(all.map(row => row.type)).toEqual(Array.from({ length: requests }, () => [
      "turn-v2", "context-usage", "turn-v2",
    ]).flat());
  } else {
    expect(all[0]?.type).toBe(mode === "repair" ? "context-usage" : "turn-v2");
    expect(all.at(-1)?.completion).toBeDefined();
  }
  return all.filter(row => row.type !== "context-usage");
}
