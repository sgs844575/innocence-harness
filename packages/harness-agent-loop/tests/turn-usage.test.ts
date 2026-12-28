import { afterEach, describe, expect, it, vi } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { streamOneHarnessStep, type HarnessStepEvent } from "@innocenceharness/harness-ai-runtime";
import { PermissionEngine } from "@innocenceharness/harness-permissions";
import type { Provider, TurnMetadata, UsageMetadata } from "@innocenceharness/harness-providers";
import { ContextManager, textMessage, type HarnessEvent } from "@innocenceharness/harness-session";
import { ToolsPlugin } from "@innocenceharness/harness-tools";
import { runLoop } from "../src";

vi.mock("@innocenceharness/harness-ai-runtime", async (original) => ({
  ...await original<typeof import("@innocenceharness/harness-ai-runtime")>(),
  streamOneHarnessStep: vi.fn(),
}));

afterEach(() => { vi.resetAllMocks(); });

const usage = { inputTokens: 500, outputTokens: 100, cachedInputTokens: 250 };
const complete: TurnMetadata = { providerId: "provider", modelId: "model", usage };
interface Step {
  metadata?: TurnMetadata;
  early?: UsageMetadata;
  failure?: "throw" | "abort" | "error";
}

async function simulate(steps: Step[], compact = false) {
  for (const [index, step] of steps.entries()) {
    vi.mocked(streamOneHarnessStep).mockImplementationOnce(async function* (): AsyncGenerator<HarnessStepEvent> {
      if (step.early) yield { type: "usage", usage: step.early };
      if (step.failure === "throw") throw new Error("Interrupted");
      if (step.failure === "abort") {
        yield { type: "abort" };
        return;
      }
      if (step.failure === "error") {
        yield { type: "error", error: { message: "Interrupted" } };
        return;
      }
      if (compact || index === steps.length - 1) yield { type: "text", text: "ok" };
      else yield { type: "toolCall", id: "call", toolName: "Probe", args: {} };
      if (step.metadata) yield { type: "finish", metadata: step.metadata };
    });
  }
  const kernel = new Context();
  await kernel.plugin(ToolsPlugin);
  const provider = {
    id: "provider",
    model: { providerId: "provider", modelId: "model", value: {} },
    async *chat() { throw new Error("Unexpected legacy call"); },
  };
  const events: HarnessEvent[] = [];
  const history = compact ? [
    textMessage("user", "first"), textMessage("assistant", "first answer"),
    textMessage("user", "second"), textMessage("assistant", "second answer"),
  ] : [];
  try {
    const result = await runLoop(history, textMessage("user", "go"), {
      tools: kernel.tools, provider, systemPrompt: "", workspaceRoot: "/tmp",
      permission: new PermissionEngine({ mode: "auto", decider: { ask: async () => "deny" } }),
      ...(compact ? { compactor: new ContextManager({ maxContextTokens: 1, keepRecent: 2 }) } : {}),
      onEvent: (event) => events.push(event),
    });
    expect(streamOneHarnessStep).toHaveBeenCalledTimes(steps.length);
    expect(events.at(-1)).toMatchObject({ type: "done", completion: result.completion });
    return { result, events };
  } finally {
    await kernel.fiber.dispose();
  }
}

describe("逐步用量完整性", () => {
  it.each(["throw", "abort", "error"] as const)("末步 %s 且未给出完成信息时只保留已知部分", async (failure) => {
    const first: TurnMetadata = { ...complete, responseId: "first", finishReason: "tool-calls" };
    const { result } = await simulate([{ metadata: first }, { failure }]);
    expect(result.completion).toMatchObject({
      providerId: first.providerId, modelId: first.modelId,
      usage, usageIncomplete: true, finishReason: failure === "abort" ? "aborted" : "error",
    });
    expect(result.stepMetadata).toEqual([first]);
    expect(result.completion).not.toHaveProperty("responseId");
    expect(result).not.toHaveProperty("finishReason");
  });

  it("末步未返回完成信息时不借用前一步的响应编号和工具结束原因", async () => {
    const first: TurnMetadata = { ...complete, responseId: "first", finishReason: "tool-calls" };
    const { result } = await simulate([{ metadata: first }, {}]);
    expect(result.completion).toMatchObject({ usageIncomplete: true, finishReason: "stop" });
    expect(result.completion).not.toHaveProperty("responseId");
    expect(result).not.toHaveProperty("finishReason");
  });

  it("有用量事件但没有完成信息时保留已知计数，有完成信息时不重复计入", async () => {
    const { result } = await simulate([
      { early: usage, metadata: complete },
      { early: { outputTokens: 9 }, failure: "abort" },
    ]);
    expect(result.completion.usage).toEqual({ ...usage, outputTokens: 109 });
    expect(result.completion.usageIncomplete).toBe(true);
    expect(result.stepMetadata).toEqual([complete]);
  });

  it("只有显式零时缺失的步骤仍不可忽略", async () => {
    const zero = { inputTokens: 0, outputTokens: 0 };
    const { result } = await simulate([{ metadata: { ...complete, usage: zero } }, {}]);
    expect(result.completion).toMatchObject({ usage: zero, usageIncomplete: true });
  });

  it("分步计数合计超过安全整数时不报告完整用量", async () => {
    const first = { ...complete, usage: { ...usage, inputTokens: Number.MAX_SAFE_INTEGER } };
    const { result } = await simulate([{ metadata: first }, { metadata: complete }]);
    expect(result.completion.usageIncomplete).toBe(true);
    expect(result.usage?.outputTokens).toBe(200);
  });

  it.each([
    { label: "首步缺完成信息", first: undefined },
    { label: "缺提供方", first: { ...complete, providerId: "" } },
    { label: "缺模型", first: { ...complete, modelId: " " } },
    { label: "提供方变更", first: { ...complete, providerId: "other" } },
    { label: "模型变更", first: { ...complete, modelId: "other" } },
  ])("$label，不把整轮归为末步的完整用量", async ({ first }) => {
    const { result } = await simulate([{ metadata: first }, { metadata: complete }]);
    expect(result.completion).toMatchObject({ providerId: "provider", modelId: "model", usageIncomplete: true });
    expect(result.usage?.inputTokens).toBe(first ? 1000 : 500);
  });

  it.each([
    { inputTokens: -1 }, { inputTokens: Number.NaN }, { outputTokens: 0.5 }, { outputTokens: Infinity },
    { outputTokens: Number.MAX_SAFE_INTEGER + 1 }, { cachedInputTokens: -1 }, { cachedInputTokens: 501 },
  ])("无效计数不能在与正常步合计后重新变得可计价 %o", async (invalid) => {
    const { result } = await simulate([{ metadata: { ...complete, usage: { ...usage, ...invalid } } }, { metadata: complete }]);
    expect(result.completion.usageIncomplete).toBe(true);
    for (const key of Object.keys(invalid) as (keyof typeof usage)[]) {
      expect(result.usage?.[key]).toBe(usage[key]);
    }
  });

  it("摘要请求缺用量不覆盖回复的完成信息和上下文计量", async () => {
    const { result, events } = await simulate([
      { metadata: { ...complete, usage: undefined, responseId: "summary" } },
      { metadata: { ...complete, responseId: "reply" } },
    ], true);
    expect(result.completion).toMatchObject({ usage, usageIncomplete: true, responseId: "reply" });
    expect(result.turns).toBe(1);
    expect(result.stepMetadata).toHaveLength(1);
    expect(events.filter((event) => event.type === "contextUsage")).toHaveLength(1);
  });

  it("旧调用方明确报告用量时保留数值，不猜测身份", async () => {
    const provider: Provider = {
      id: "legacy",
      async *chat() {
        yield { type: "text", text: "done" };
        yield { type: "usage", inputTokens: 0, outputTokens: 10 };
      },
    };
    const kernel = new Context();
    await kernel.plugin(ToolsPlugin);
    try {
      const { completion } = await runLoop([], textMessage("user", "test"), {
        provider, tools: kernel.tools, systemPrompt: "", workspaceRoot: "/tmp", onEvent() {},
        permission: new PermissionEngine({ mode: "auto", decider: { ask: async () => "deny" } }),
      });
      expect(completion).toEqual({
        usage: { inputTokens: 0, outputTokens: 10 }, usageIncomplete: true, finishReason: "stop", aborted: false,
      });
    } finally {
      await kernel.fiber.dispose();
    }
  });
});
