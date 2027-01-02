import { describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { Context } from "@innocenceharness/kernel";
import { ToolsPlugin } from "@innocenceharness/harness-tools";
import { PermissionEngine } from "@innocenceharness/harness-permissions";
import type { Provider, ProviderStep } from "@innocenceharness/harness-providers";
import { ContextManager, textMessage, type HarnessEvent, type Message } from "@innocenceharness/harness-session";
import { runLoop } from "../src";

const image = { key: "sha256:" + "a".repeat(64), mediaType: "image/png", byteLength: 3, estimatedTokens: 100 };
const attachment = {
  type: "attachment" as const, name: "a.png", source: image,
  representations: [{ kind: "image" as const, content: image }],
};

function value() {
  return new MockLanguageModelV3({ doGenerate: {
    content: [{ type: "text", text: "Done" }], warnings: [], finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
  } });
}

async function run(step: ProviderStep, history: Message[] = [], input: Message = { role: "user", parts: [attachment] }) {
  const kernel = new Context();
  const events: HarnessEvent[] = [];
  const resolveStep = vi.fn(async () => step);
  const resolveAttachment = vi.fn(async () => [{ type: "image" as const, image: "QUJD", mediaType: "image/png" }]);
  try {
    await kernel.plugin(ToolsPlugin);
    const result = await runLoop(history, input, {
      provider: { id: "boundary", resolveStep, async *chat() { throw new Error("Unexpected fallback"); } },
      tools: kernel.tools, permission: new PermissionEngine({ mode: "auto", decider: { ask: async () => "deny" } }),
      compactor: new ContextManager({ keepRecent: 1, contextWindow: 9, maxInput: 3, maxOutput: 2 }),
      systemPrompt: "Test", workspaceRoot: "/tmp", onEvent: (event) => events.push(event), resolveAttachment,
    });
    return { result, events, resolveStep, resolveAttachment };
  } finally {
    await kernel.fiber.dispose();
  }
}

describe("模型步的实际转换", () => {
  it.each([
    { image: false, maxInput: 500 }, { image: undefined, maxInput: 500 }, { image: true, maxInput: 150 },
  ])("模型切换后页图无法发送时保留原输入，不发摘要或降级请求 $image/$maxInput", async (flags) => {
    const runtime = value();
    const provider = {
      id: "current", model: {
        providerId: "current", modelId: "m", value: runtime, capabilities: { streaming: false },
      },
      async *chat(): AsyncGenerator<never> { throw new Error("Unexpected fallback"); },
    };
    const pages: Message = { role: "user", parts: [{
      type: "attachment", name: "scan.pdf", source: { ...image, mediaType: "application/pdf" },
      representations: [2, 4].map((page) => ({ kind: "image", content: image, page })),
    }] };
    const history = [textMessage("user", "x".repeat(2000)), textMessage("assistant", "reply")];
    const { result, resolveAttachment } = await run({ provider, inputImage: flags.image, limits: { maxInput: flags.maxInput } }, history, pages);
    expect(result.completion.finishReason).toBe("error");
    expect(runtime.doGenerateCalls).toHaveLength(0);
    expect(resolveAttachment).not.toHaveBeenCalled();
    expect(history[2]).toEqual(pages);
    expect(history[3]?.role).toBe("assistant");
  });

  it("真实模型请求不携带本地执行终态，保留原参数中同名字段和错误文本", async () => {
    const runtime = value();
    const provider = {
      id: "current",
      model: { providerId: "current", modelId: "m", value: runtime, capabilities: { streaming: false } },
      async *chat(): AsyncGenerator<never> { throw new Error("Unexpected fallback"); },
    };
    const history: Message[] = [
      { role: "assistant", parts: [{ type: "toolCall", id: "a", toolName: "Inspect", args: { outcome: "existing" } }] },
      { role: "user", parts: [{ type: "toolResult", toolCallId: "a", content: "kept", isError: true, outcome: "aborted" }] },
    ];
    const { result } = await run({ provider }, history);
    expect(result.finalText).toBe("Done");
    const prompt = JSON.stringify(runtime.doGenerateCalls[0]!.prompt);
    expect(prompt).toContain('"outcome":"existing"');
    expect(prompt).not.toContain("aborted");
    expect(prompt).toContain("kept");
    expect(history[1]!.parts[0]).toHaveProperty("outcome", "aborted");
  });

  it.each([
    { model: true, provider: true, step: false, enabled: false },
    { model: false, provider: true, step: true, enabled: false },
    { model: true, provider: false, step: true, enabled: false },
    { model: "unknown", provider: "unknown", step: undefined, enabled: false },
    { model: "unknown", provider: "unknown", step: true, enabled: true },
    { model: true, provider: "unknown", step: undefined, enabled: true },
  ] as const)("任一显式禁用均不传图片，未声明从本步读取 $model / $provider / $step", async (flags) => {
    const runtime = value();
    const provider = {
      id: "current", capabilities: { inputImage: flags.provider },
      model: { providerId: "current", modelId: "current", value: runtime,
        capabilities: { streaming: false, inputImage: flags.model } },
      async *chat(): AsyncGenerator<never> { throw new Error("Unexpected fallback"); },
    };
    const { result, resolveAttachment } = await run({
      provider, inputImage: flags.step, limits: { maxInput: flags.enabled ? 500 : 50, maxOutput: 77 },
    });
    expect(result.finalText).toBe("Done");
    expect(resolveAttachment).toHaveBeenCalledWith(attachment, flags.enabled);
    expect(runtime.doGenerateCalls).toHaveLength(1);
    expect(runtime.doGenerateCalls[0].maxOutputTokens).toBe(77);
    const prompt = JSON.stringify(runtime.doGenerateCalls[0].prompt);
    if (flags.enabled) expect(prompt).not.toContain("omitted");
    else expect(prompt).toContain("image input is disabled");
  });

  it("新步骤无硬限制时，不以初次的最大输入与窗口压缩本来可容纳的历史", async () => {
    const runtime = value();
    const provider = {
      id: "current", model: {
        providerId: "current", modelId: "m", value: runtime, capabilities: { streaming: false },
      },
      async *chat(): AsyncGenerator<never> { throw new Error("Unexpected fallback"); },
    };
    const old = "x".repeat(2000);
    const history = [textMessage("user", old), textMessage("assistant", "reply")];
    const { result, events, resolveStep } = await run({ provider }, history);
    expect(result.finalText).toBe("Done");
    expect(resolveStep).toHaveBeenCalledOnce();
    expect(runtime.doGenerateCalls).toHaveLength(1);
    expect(runtime.doGenerateCalls[0].maxOutputTokens).toBeUndefined();
    expect(JSON.stringify(runtime.doGenerateCalls[0].prompt)).toContain(old);
    expect(events.some((event) => event.type === "compaction")).toBe(false);
    expect(events.find((event) => event.type === "contextUsage")).toMatchObject({ providerId: "current", contextWindow: undefined });
  });

  it("旧式会话提供方也不接收未确认的图片，历史原件不被改写", async () => {
    let received: Message[] = [];
    const provider: Provider = {
      id: "legacy",
      async *chat(request) {
        received = request.messages;
        yield { type: "text", text: "Done" };
      },
    };
    const history: Message[] = [
      { role: "assistant", parts: [{ type: "toolCall", id: "a", toolName: "Inspect", args: {} }] },
      { role: "user", parts: [{ type: "toolResult", toolCallId: "a", content: "kept", previewRef: image,
        images: [{ mediaType: "image/png", data: "QUJD" }] }] },
    ];
    const prior = structuredClone(history);
    const { result } = await run({ provider }, history);
    expect(result.finalText).toBe("Done");
    expect(JSON.stringify(received)).not.toMatch(/QUJD|image\/png/);
    expect(JSON.stringify(received)).toContain("kept");
    expect(history.slice(0, 2)).toEqual(prior);
    expect(history[2].parts[0]).toEqual(attachment);
  });
});
