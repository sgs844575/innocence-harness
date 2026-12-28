import { describe, expect, it } from "vitest";
import { isModelParameters } from "../src/index";

describe("请求体附加参数", () => {
  it("允许合法的嵌套值和空对象", () => {
    expect(isModelParameters({})).toBe(true);
    expect(isModelParameters({ temperature: 0, top_p: 0.4, flags: [false, null, { tag: "test" }] })).toBe(true);
  });

  it.each(["__proto__", "prototype", "constructor", "Model", "api_key", "authorization", "base-url",
    "messages", "contents", "input", "stream", "tools", "tool_choice", "max_tokens", "maxOutputTokens",
    "thinkingConfig", "system_instruction", "response_schema", "parallel.tool.calls", "credentials", "headers",
    "conversation", "previous_response_id", "user", "enable_thinking", "x-api-key", "x-service-api-key", "auth_token",
    "client_secret", "session_id", "safety_identifier", "extra_body",
    "cachedContent", "mcp_servers", "web_search_options", "output_config", "text.format", "candidateCount", "n", "modalities",
  ])("保留字段 %s 不能经任意层覆盖", (key) => {
    expect(isModelParameters({ [key]: true })).toBe(false);
    expect(isModelParameters({ options: [{ generationConfig: { [key]: true } }] })).toBe(false);
  });

  it("拒绝循环、不可序列化和非有限值", () => {
    const loop: unknown[] = [];
    loop.push(loop);
    for (const value of [null, [], 1, { x: undefined }, { x: Infinity }, { x: NaN }, { x: 1n },
      { x: new Map() }, { loop }, { x: new Date() }, { x: () => false }, { nested: Object.create({ x: 1 }) }]) {
      expect(isModelParameters(value)).toBe(false);
    }
  });
});
