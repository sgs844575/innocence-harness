import { describe, expect, it } from "vitest";
import { generateText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import type { Message } from "@innocenceharness/harness-providers";
import { toSdkMessages } from "../src/message-mapping";

function replyModel() {
  return new MockLanguageModelV3({ doGenerate: {
    content: [{ type: "text", text: "Resumed." }],
    finishReason: { unified: "stop", raw: "stop" },
    usage: {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    },
    warnings: [],
  } });
}

describe("incomplete tool history replay", () => {
  it.each([
    { continueTurn: false, withImage: false },
    { continueTurn: true, withImage: false },
    { continueTurn: true, withImage: true },
  ])("repairs missing results before a continuation: %o", async ({ continueTurn, withImage }) => {
    const history: Message[] = [{ role: "assistant", parts: [
      { type: "text", text: "Checking." },
      { type: "toolCall", id: "missing", toolName: "inspect", args: {} },
      { type: "toolCall", id: "done", toolName: "inspect", args: {} },
    ] }, { role: "user", parts: [
      { type: "toolResult", toolCallId: "done", content: "Actual output",
        ...(withImage ? { images: [{ mediaType: "image/png", data: "WQ==" }] } : {}) },
    ] }];
    if (continueTurn) history.push({ role: "user", parts: [{ type: "text", text: "Continue." }] });
    const snapshot = structuredClone(history);
    const mapped = await toSdkMessages(history);
    expect(mapped[1]).toMatchObject({ role: "tool", content: [{
      toolCallId: "missing", toolName: "inspect",
      output: { type: "error-text", value: expect.stringContaining("Execution status is unknown") },
    }] });
    expect(mapped[2]).toMatchObject({ role: "tool", content: [{
      toolCallId: "done", output: { type: "text", value: expect.stringContaining("Actual output") },
    }] });
    if (withImage) expect(mapped[3]?.role).toBe("user");
    const model = replyModel();
    await generateText({ model, messages: mapped });
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(history).toEqual(snapshot);
    expect(await toSdkMessages(history)).toEqual(mapped);
  });

  it("preserves results recorded in separate messages without adding placeholders", async () => {
    const mapped = await toSdkMessages([
      { role: "assistant", parts: [
        { type: "toolCall", id: "a", toolName: "inspect", args: {} },
        { type: "toolCall", id: "b", toolName: "inspect", args: {} },
      ] },
      { role: "user", parts: [{ type: "toolResult", toolCallId: "a", content: "A" }] },
      { role: "user", parts: [{ type: "toolResult", toolCallId: "b", content: "B", isError: true }] },
    ]);
    expect(mapped).toHaveLength(3);
    expect(JSON.stringify(mapped)).not.toContain("Execution status is unknown");
  });
});

describe("工具结果分段回放", () => {
  const assistant = { role: "assistant" as const, parts: ["a", "b"].map((id) => ({
    type: "toolCall" as const, id, toolName: "Read", args: { path: id },
  })) };
  const image = { type: "toolResult" as const, toolCallId: "a", content: "A", images: [{ mediaType: "image/png", data: "WQ==" }] };
  const text = { type: "toolResult" as const, toolCallId: "b", content: "B" };
  const ref = { key: `sha256:${"a".repeat(64)}`, mediaType: "image/png", byteLength: 1 };
  const note = { type: "text" as const, text: "Continue." };
  const identity = (invocationId?: unknown) => invocationId === undefined ? {} : { invocationId };
  const call = (id?: unknown) => ({ type: "toolCall" as const, id: "dup", ...identity(id), toolName: "Read", args: {} });
  const result = (id: unknown, content: string) => ({ type: "toolResult" as const, toolCallId: "dup", ...identity(id), content });

  it.each([false, true])("先送达全部真实结果，再送图像和后续用户消息（分段 %s）", async (split) => {
    const history: Message[] = [
      assistant,
      ...(split ? [[image], [text]] : [[image, text]]).map((parts) => ({ role: "user" as const, parts })),
      { role: "user", parts: [note] },
    ];
    const before = structuredClone(history);
    const messages = await toSdkMessages(history);
    const model = replyModel();
    await generateText({ model, messages, maxRetries: 0 });
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(model.doGenerateCalls[0]!.prompt).toMatchObject([
      { role: "assistant" },
      { role: "tool", content: [{ toolCallId: "a" }, { toolCallId: "b" }] },
      { role: "user", content: [{ type: "file", mediaType: "image/png" }, { type: "text" }] },
      { role: "user", content: [note] },
    ]);
    expect(JSON.stringify(messages)).not.toContain("Execution status is unknown");
    expect(history).toEqual(before);
  });

  it("缺失的图片与可用的图片共享本步的图像消息，不阻断后续结果", async () => {
    const history: Message[] = [
      assistant,
      { role: "user", parts: [{ type: "toolResult", toolCallId: "a", content: "A", previewRef: ref }] },
      { role: "user", parts: [{ ...text, previewRef: ref }] },
    ];
    const messages = await toSdkMessages(history, async (part) => {
      if (part.name === "tool call a") throw new Error("missing");
      return [{ type: "image", image: "Qg==", mediaType: "image/png" }];
    });
    expect(messages.map((row) => row.role)).toEqual(["assistant", "tool", "tool", "user"]);
    expect(messages[3]?.content).toMatchObject([
      { type: "text", text: expect.stringContaining("tool call a is unavailable") },
      { type: "text", text: expect.stringContaining("tool call b") },
      { type: "image", image: "Qg==" },
      { type: "text", text: expect.stringContaining("tool calls") },
    ]);
    expect(JSON.stringify(messages)).not.toContain(ref.key);
    const model = replyModel();
    await generateText({ model, messages, maxRetries: 0 });
    expect(model.doGenerateCalls).toHaveLength(1);
  });

  it("分段工具结果与用户附件混合时，保留所有文本和附件顺序", async () => {
    const messages = await toSdkMessages([
      assistant,
      { role: "user", parts: [image, { type: "text", text: "First" }] },
      { role: "user", parts: [text, { type: "text", text: "Before" },
        { type: "attachment", name: "extra.png", source: ref, representations: [{ kind: "image", content: ref }] }, note] },
    ], async () => [{ type: "image", image: "WA==", mediaType: "image/png" }]);
    expect(messages.map((row) => row.role)).toEqual(["assistant", "tool", "tool", "user", "user", "user"]);
    expect(messages[3]?.content).toMatchObject([{ type: "image", image: "WQ==" }, { type: "text" }]);
    expect(messages[4]?.content).toBe("First");
    expect(messages[5]?.content).toMatchObject([{ text: "Before" }, { image: "WA==" }, note]);
  });

  it("同一工具重号且结果逆序时按实例编号配对，内部编号不进入模型请求", async () => {
    const history = [
      { role: "assistant" as const, parts: [call("private-1"), call("private-2")] },
      { role: "user" as const, parts: [result("private-2", "second"), result("private-1", "first")] },
    ];
    const mapped = await toSdkMessages(history);
    expect(mapped[1]?.content).toMatchObject([
      { toolCallId: "dup", output: { value: expect.stringContaining("first") } },
      { toolCallId: "dup", output: { value: expect.stringContaining("second") } },
    ]);
    expect(JSON.stringify(mapped)).not.toContain("private-");
  });

  it("同编号但缺少一条结果时只修复缺项，不混用其他步骤的结果或图像", async () => {
    const history = [
      { role: "assistant" as const, parts: [call("first"), call("second")] },
      { role: "user" as const, parts: [{ ...result("first", "saved"), images: image.images }] },
      { role: "assistant" as const, parts: [call("next")] },
      { role: "user" as const, parts: [result("next", "another")] },
    ];
    const messages = await toSdkMessages(history);
    expect(messages.map((row) => row.role)).toEqual(["assistant", "tool", "tool", "user", "assistant", "tool"]);
    expect(messages[1]?.content).toMatchObject([{ output: { value: expect.stringContaining("saved") } }]);
    expect(messages[2]?.content).toMatchObject([{ output: { type: "error-text", value: expect.stringContaining("unknown") } }]);
    expect(messages[5]?.content).toMatchObject([{ output: { value: expect.stringContaining("another") } }]);
  });

  it("旧记录即使复用了同一个对象也按完整的结果顺序配对", async () => {
    const legacyCall = call();
    const mapped = await toSdkMessages([
      { role: "assistant", parts: [legacyCall, legacyCall] },
      { role: "user", parts: [result(undefined, "old-a"), result(undefined, "old-b")] },
    ]);
    expect(mapped[1]?.content).toMatchObject([
      { output: { value: expect.stringContaining("old-a") } },
      { output: { value: expect.stringContaining("old-b") } },
    ]);
  });

  it.each([
    { calls: [call(), call()], results: [result(undefined, "ambiguous")] },
    { calls: [call("a"), call("a")], results: [result("a", "ambiguous")] },
    { calls: [call("a"), call("b")], results: [result("b", "ambiguous"), result("b", "ambiguous")] },
  ])("缺项重号或重复实例无法确认归属时不发送不可靠的结果 %#", async ({ calls, results }) => {
    const mapped = await toSdkMessages([
      { role: "assistant", parts: calls },
      { role: "user", parts: results },
    ]);
    expect(JSON.stringify(mapped)).not.toContain("ambiguous");
    expect(mapped[1]?.content).toMatchObject([{ output: { type: "error-text" } }, { output: { type: "error-text" } }]);
  });

  it.each(["", "  ", 1, null])("显式无效实例编号 %s 不参与旧记录配对，也不向模型发送图片", async (invalid) => {
    const mapped = await toSdkMessages([
      { role: "assistant", parts: [call(invalid)] },
      { role: "user", parts: [result(undefined, "bad-call")] },
      { role: "assistant", parts: [call()] },
      { role: "user", parts: [{ ...result(invalid, "bad-result"), images: image.images }] },
    ]);
    expect(mapped.map((row) => row.role)).toEqual(["assistant", "tool", "assistant", "tool"]);
    expect(JSON.stringify(mapped)).not.toMatch(/bad-call|bad-result|WQ==/);
  });

  it.each(["", "  ", " a", "a "])("无效的模型或实例编号即使两端相同也不能配对 %j", async (id) => {
    const mapped = await toSdkMessages([
      { role: "assistant", parts: [{ ...call("valid"), id }, call(id)] },
      { role: "user", parts: [{ ...result("valid", "bad-call"), toolCallId: id }, result(id, "bad-result")] },
    ]);
    expect(JSON.stringify(mapped)).not.toMatch(/bad-call|bad-result/);
    expect(mapped[1]?.content).toMatchObject([{ output: { type: "error-text" } }, { output: { type: "error-text" } }]);
  });

  const ambiguous = result(undefined, "ambiguous");
  const different = assistant.parts[1]!;
  it.each([
    { calls: [call(), call(), different], results: [ambiguous, ambiguous], unique: false },
    { calls: [call(), call(), different], results: [ambiguous, text, ambiguous], unique: true },
    { calls: [call(), call(), call("key")], results: [ambiguous, ambiguous, result("key", "B")], unique: true },
    ...["precheck", "durationMs", "permissionSource", "permissionNoteStart"].map((field) => ({
      calls: [call(), call(), different], results: [ambiguous, ambiguous, { ...text, [field]: 0 }], unique: true,
    })),
  ])("顺序、完整性或实况信息不符合旧版约定时拒绝猜测重号结果 %#", async ({ calls, results, unique }) => {
    const mapped = await toSdkMessages([
      { role: "assistant", parts: calls },
      { role: "user", parts: results },
    ]);
    expect(JSON.stringify(mapped)).not.toContain("ambiguous");
    if (unique) expect(mapped[2]?.content).toMatchObject([{ output: { value: expect.stringContaining("B") } }]);
  });

  it("未赋值的可选实例编号仍按旧版处理", async () => {
    const legacy = { ...call(), invocationId: undefined };
    const mapped = await toSdkMessages([
      { role: "assistant", parts: [legacy, legacy] },
      { role: "user", parts: [result(undefined, "old-a"), result(undefined, "old-b")] },
    ]);
    expect(JSON.stringify(mapped)).toMatch(/old-a.*old-b/);
  });

  it.each([null, {}, { ...ref, mediaType: 5 }, { ...ref, mediaType: "image/unknown" },
    { ...ref, key: "broken" }, { ...ref, byteLength: -1 }])("无效预览引用降级为占位符，禁止使用旧内联数据 %#", async (bad) => {
    let count = 0;
    const mapped = await toSdkMessages([
      assistant,
      { role: "user", parts: [{ ...image, previewRef: bad as typeof ref }, text] },
    ], async () => { count++; return []; });
    expect(count).toBe(0);
    expect(mapped[2]?.content).toMatchObject([{ text: expect.stringContaining("tool call a is unavailable") }]);
    expect(JSON.stringify(mapped)).not.toContain("WQ==");
  });

  it("失败的预览和文档引用都不向模型发送图片", async () => {
    let count = 0;
    const mapped = await toSdkMessages([
      assistant,
      { role: "user", parts: [
        { ...image, previewRef: ref, isError: true },
        { ...text, previewRef: { ...ref, mediaType: "application/vnd.innocenceharness.preview+json" } },
      ] },
    ], async () => { count++; return []; });
    expect(count).toBe(0);
    expect(mapped.map((row) => row.role)).toEqual(["assistant", "tool"]);
    expect(mapped[1]?.content).toMatchObject([{ output: { type: "error-text" } }, { output: { type: "text" } }]);
  });
});
