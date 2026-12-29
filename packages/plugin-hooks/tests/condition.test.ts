import { describe, expect, it } from "vitest";
import type { Provider } from "@innocenceharness/harness-providers";
import { createHookConditionEvaluator, HOOK_EVALUATOR_HISTORY_LIMIT } from "../src/condition";
import { parseHookDefinitions } from "../src/config";

function providerWith(text: string, capture?: (system: string, messages: unknown[]) => void): Provider {
  return {
    id: "condition-test",
    async *chat(req) {
      capture?.(req.system, req.messages);
      yield { type: "text", text };
    },
  };
}

describe("hook condition evaluator", () => {
  it("按条件请求解析动态提供方，向模型传下中止信号并逐次释放", async () => {
    const controller = new AbortController();
    const { signal } = controller;
    const calls: string[] = [];
    const seen: (AbortSignal | undefined)[] = [];
    const provider: Provider = {
      id: "live",
      async *chat() { throw new Error("Unexpected static request"); },
      async resolveStep(active) {
        seen.push(active);
        calls.push("resolve");
        return {
          provider: {
            id: "step",
            async *chat(request) {
              seen.push(request.signal);
              calls.push(JSON.stringify(request.messages).includes("signal") ? "leak" : "chat");
              yield { type: "text", text: '{"ok":true}' };
            },
          },
          release: () => { calls.push("release"); },
        };
      },
    };
    const evaluator = createHookConditionEvaluator(provider, () => []);
    for (let i = 0; i < 2; i++) {
      expect(await evaluator.evaluate({ condition: "only when ready", hook: { signal } })).toEqual({ ok: true });
    }
    expect(calls).toEqual(["resolve", "chat", "release", "resolve", "chat", "release"]);
    expect(seen).toHaveLength(4);
    expect(seen.every((item) => item === signal)).toBe(true);
  });

  it("解析期间取消的条件不再调用模型或退回原提供方，仍释放刚取到的资源", async () => {
    const controller = new AbortController();
    const calls: string[] = [];
    const provider: Provider = {
      id: "live",
      async *chat() { calls.push("static"); yield { type: "text", text: '{"ok":true}' }; },
      async resolveStep() {
        controller.abort();
        return {
          provider: providerWith('{"ok":true}', () => { calls.push("chat"); }),
          release: () => { calls.push("release"); },
        };
      },
    };
    const evaluator = createHookConditionEvaluator(provider, () => []);
    const decision = await evaluator.evaluate({ condition: "check", hook: { signal: controller.signal } });
    expect(decision.ok).toBe(false);
    expect(calls).toEqual(["release"]);
  });

  it("passes only the recent history tail and states the omitted count", async () => {
    const history = Array.from({ length: HOOK_EVALUATOR_HISTORY_LIMIT + 3 }, (_, i) => ({
      role: "user" as const,
      parts: [{ type: "text" as const, text: `m${i}` }],
    }));
    let system = "";
    let messages: unknown[] = [];
    const evaluator = createHookConditionEvaluator(
      providerWith('{"ok":true,"reason":"matches"}', (s, m) => {
        system = s;
        messages = m;
      }),
      () => history,
    );
    await expect(evaluator.evaluate({ condition: "only when relevant", hook: { toolName: "Write" } })).resolves.toEqual({
      ok: true,
      reason: "matches",
    });
    expect(system).toContain("3 message(s) omitted");
    const payload = JSON.stringify(messages);
    expect(payload).toContain(`m${history.length - HOOK_EVALUATOR_HISTORY_LIMIT}`);
    expect(payload).not.toContain("m0");
  });

  it("fails closed on malformed JSON or provider failure", async () => {
    const malformed = createHookConditionEvaluator(providerWith("not json"), () => []);
    await expect(malformed.evaluate({ condition: "x", hook: {} })).resolves.toMatchObject({ ok: false });
    const failed: Provider = { id: "bad", async *chat() { throw new Error("down"); } };
    const unavailable = createHookConditionEvaluator(failed, () => []);
    await expect(unavailable.evaluate({ condition: "x", hook: {} })).resolves.toMatchObject({ ok: false });
  });
});

describe("hook condition configuration", () => {
  it("parses a non-empty condition and rejects invalid values", () => {
    const parsed = parseHookDefinitions([{ event: "preToolCall", command: "node hook.js", condition: "only safe writes" }]);
    expect(parsed.hooks[0]).toMatchObject({ condition: "only safe writes" });
    expect(parseHookDefinitions([{ event: "preToolCall", command: "node hook.js", condition: "" }]).hooks).toEqual([]);
    expect(parseHookDefinitions([{ event: "preToolCall", command: "node hook.js", condition: 1 }]).warnings[0]).toContain("condition");
  });
});
