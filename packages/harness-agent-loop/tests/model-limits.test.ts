import { afterEach, describe, expect, it, vi } from "vitest";
import { Context } from "@innocenceharness/kernel";
import { streamOneHarnessStep, type HarnessStepEvent } from "@innocenceharness/harness-ai-runtime";
import { PermissionEngine } from "@innocenceharness/harness-permissions";
import type { Provider, ProviderModel } from "@innocenceharness/harness-providers";
import { ContextManager, SUMMARIZE_SYSTEM_PROMPT, textMessage, type HarnessEvent, type Message } from "@innocenceharness/harness-session";
import { ToolsPlugin, type Tool } from "@innocenceharness/harness-tools";
import { runLoop } from "../src";

vi.mock("@innocenceharness/harness-ai-runtime", async (original) => ({
  ...await original<typeof import("@innocenceharness/harness-ai-runtime")>(),
  streamOneHarnessStep: vi.fn(),
}));

afterEach(() => { vi.resetAllMocks(); });

const model = (options: Partial<ProviderModel>): Provider & { model: ProviderModel } => ({
  id: "p",
  model: { providerId: "p", modelId: "m", value: {}, ...options },
  async *chat() { throw new Error("Unexpected fallback"); },
});
const call = (id: string) => ({ type: "toolCall" as const, id, toolName: "Read", args: {} });
const answer = { type: "text" as const, text: "Done" };
const complete = { type: "finish" as const, metadata: {
  providerId: "p", modelId: "m", usage: { inputTokens: 10, outputTokens: 1 }, finishReason: "stop" as const,
} };
function steps(...turns: HarnessStepEvent[][]) {
  for (const turn of turns) {
    vi.mocked(streamOneHarnessStep).mockImplementationOnce(async function* () {
      yield* turn;
      yield complete;
    });
  }
}
const read = (execute: Tool["execute"]): Tool => ({
  name: "Read", description: "Read", readOnly: true, sideEffect: "none",
  parameters: { type: "object" }, permissionResource: () => ({ action: "read", kind: "file", scope: "a" }),
  execute,
});

async function run(provider: Provider, options: {
  tool?: Tool; history?: Message[]; input?: Message; system?: string; compactor?: ContextManager; child?: boolean;
} = {}) {
  const ctx = new Context();
  await ctx.plugin(ToolsPlugin);
  const history = options.history ?? [];
  const events: HarnessEvent[] = [];
  try {
    if (options.tool) ctx.tools.register(options.tool);
    const result = await runLoop(history, options.input ?? textMessage("user", "问题"), {
      provider, tools: ctx.tools, permission: new PermissionEngine({ mode: "auto", decider: { ask: async () => "deny" } }),
      systemPrompt: options.system ?? "设置", workspaceRoot: "/tmp", compactor: options.compactor,
      ...(options.child ? { permissionOrigin: { kind: "subagent" as const, childId: "child" } } : {}),
      onEvent: (event) => events.push(event),
    });
    return { result, events, history };
  } finally {
    await ctx.fiber.dispose();
  }
}

describe("按请求执行模型配置", () => {
  it.each([false, true])("系统和本轮消息合计达到输入上限仍可用，仅给本步剩余窗口（子代理 %s）", async (child) => {
    const provider = model({ requestOptions: { maxInput: 4, contextWindow: 8, maxTokens: 7 } });
    steps([answer]);
    const { result } = await run(provider, { child });
    expect(result.finalText).toBe("Done");
    expect(vi.mocked(streamOneHarnessStep).mock.calls[0]![0].model.requestOptions)
      .toMatchObject({ maxInput: 4, contextWindow: 8, maxTokens: 4 });
    expect(provider.model.requestOptions?.maxTokens).toBe(7);
  });

  it.each([
    { maxInput: 3 }, { contextWindow: 4 }, { contextWindow: 12, maxTokens: 10, reasoningTokenBudget: 8 },
  ])("窗口不足时拒绝发出请求，保留原有历史和输入 %j", async (requestOptions) => {
    const seed = textMessage("assistant", "a");
    const { result, events, history } = await run(model({ requestOptions }), { history: [seed] });
    expect(result.completion.finishReason).toBe("error");
    expect(events).toContainEqual(expect.objectContaining({ type: "error", fatal: true }));
    expect(streamOneHarnessStep).not.toHaveBeenCalled();
    expect(history.slice(0, 2)).toEqual([seed, textMessage("user", "问题")]);
  });

  it("工具描述、参数和附件表示的开销都进入输入预算", async () => {
    const provider = model({ requestOptions: { maxInput: 5 } });
    const tool = read(async () => ({ content: "ok" }));
    expect((await run(provider, { tool })).result.completion.finishReason).toBe("error");
    const content = { mediaType: "image/png", key: "sample", byteLength: 100, estimatedTokens: 6 };
    const input: Message = { role: "user", parts: [{
      type: "attachment", name: "a", source: content, representations: [{ kind: "image", content }],
    }] };
    expect((await run(provider, { input })).result.completion.finishReason).toBe("error");
    expect(streamOneHarnessStep).not.toHaveBeenCalled();
  });

  it.each([true, false])("工具内联图第二步预算与图片开关一致，图片 %s", async (inputImage) => {
    steps([call("image")], [answer]);
    const { result } = await run(model({ capabilities: { inputImage }, requestOptions: { maxInput: 240 } }), {
      tool: read(async () => ({ content: "sample", images: [{ mediaType: "image/png", data: "QUJD" }] })),
    });
    expect(result.completion.finishReason).toBe(inputImage ? "error" : "stop");
  });

  it("自动思考预算只预留协议要求的最低值", async () => {
    steps([answer]);
    const { result } = await run(model({ requestOptions: {
      contextWindow: 10, maxTokens: 9, reasoningTokenBudget: 8, minimumReasoningTokens: 5,
    } }));
    expect(result.finalText).toBe("Done");
    expect(vi.mocked(streamOneHarnessStep).mock.calls[0]![0].model.requestOptions?.maxTokens).toBe(6);
  });

  it("转换后的请求超限时不提交压缩结果", async () => {
    steps([{ type: "text", text: "Summary" }], [{ type: "error", error: { message: "Model input limit exceeded" } }]);
    const history = [textMessage("user", "x".repeat(1_410)), textMessage("assistant", "old")];
    const before = [...history];
    const { result, events } = await run(model({ requestOptions: { maxInput: 440 } }), {
      history, compactor: new ContextManager({ keepRecent: 1 }),
    });
    expect(result.completion.finishReason).toBe("error");
    expect(history.slice(0, 2)).toEqual(before);
    expect(events.some((event) => event.type === "compaction")).toBe(false);
  });

  it("每步重新核对工具结果，长结果阻止下次请求并保留上一步计费", async () => {
    steps([call("a")]);
    const { result, history } = await run(model({ requestOptions: { maxInput: 40 } }), {
      tool: read(async () => ({ content: "字".repeat(50) })),
    });
    expect(streamOneHarnessStep).toHaveBeenCalledTimes(1);
    expect(history[2]?.parts[0]).toMatchObject({ type: "toolResult", content: "字".repeat(50) });
    expect(result.completion).toMatchObject({ finishReason: "error", usage: complete.metadata.usage });
    expect(result.completion.usageIncomplete).toBeUndefined();
  });

  it("自动压缩使用同一模型上限，摘要及主请求分别核对窗口", async () => {
    steps([{ type: "text", text: "Summary" }], [answer]);
    const history = [textMessage("user", "x".repeat(1_410)), textMessage("assistant", "old")];
    const { result, events } = await run(model({ requestOptions: { maxInput: 440, maxTokens: 500, contextWindow: 520 } }), {
      history, compactor: new ContextManager({ keepRecent: 1 }),
    });
    const calls = vi.mocked(streamOneHarnessStep).mock.calls.map(([request]) => request);
    expect(calls.map((req) => req.system)).toEqual([SUMMARIZE_SYSTEM_PROMPT, "设置"]);
    expect(calls[0]!.model.requestOptions!.maxTokens).toBeLessThan(170);
    expect(calls[1]!.model.requestOptions!.maxTokens).toBeGreaterThan(350);
    expect(events).toContainEqual({ type: "compaction", removedMessages: 2 });
    expect(history.at(-2)).toEqual(textMessage("user", "问题"));
    expect(result.completion.usage).toEqual({ inputTokens: 20, outputTokens: 2 });
  });

  it.each(["legacy", "native"])("禁用工具后不发送规格、不执行越界调用（%s）", async (path) => {
    const execute = vi.fn(async () => ({ content: "unexpected" }));
    const seen: unknown[] = [];
    const provider = path === "legacy" ? {
      id: "legacy", capabilities: { tools: false },
      async *chat(request) {
        if (seen.push(request.tools) === 1) yield call("x");
        yield answer;
      },
    } satisfies Provider : model({ capabilities: { tools: false }, requestOptions: { maxInput: 4 } });
    if (path === "native") steps([call("x"), answer], [answer]);
    const { result, events, history } = await run(provider, { tool: read(execute) });
    if (path === "native") seen.push(...vi.mocked(streamOneHarnessStep).mock.calls.map(([req]) => req.tools));
    expect(seen).toEqual([[]]);
    expect(result.finalText).toBe("Done");
    expect(execute).not.toHaveBeenCalled();
    expect(history).toHaveLength(2);
    expect(events.some((event) => event.type === "toolCall" || event.type === "permission")).toBe(false);
  });

  it("模型不支持并行工具时只读调用依次执行", async () => {
    steps([call("first"), call("second")], [answer]);
    const actions: string[] = [];
    const tool = read(async () => {
      actions.push("start");
      await new Promise<void>((done) => setImmediate(done));
      actions.push("end");
      return { content: "ok" };
    });
    await run(model({ capabilities: { parallelTools: false } }), { tool });
    expect(actions).toEqual(["start", "end", "start", "end"]);
  });
});
