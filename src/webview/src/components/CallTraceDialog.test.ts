import { describe, expect, it } from "vitest";
import type { ChatMessage, ToolCallPart, ToolResultPart } from "../../../shared/ipc";
import { callTraceRows } from "./CallTraceDialog";

describe("callTraceRows", () => {
  const call = (path: string, invocationId?: string): ToolCallPart => ({
    type: "toolCall", toolName: "Read", id: "shared", args: { path }, invocationId,
  });
  const result = (content: string, isError = false, invocationId?: string): ToolResultPart => ({
    type: "toolResult", toolCallId: "shared", content, isError, invocationId,
  });
  const message = (id: string, parts: ChatMessage["parts"], role: ChatMessage["role"] = "assistant"): ChatMessage =>
    ({ id, role, createdAt: 1, parts });

  it("跨轮或重试复用编号时，独立保留成功、失败与未返回的调用", () => {
    const rows = callTraceRows([
      message("first", [call("first"), result("initial")]),
      message("retry", [call("second"), result("failure", true)]),
      message("pending", [call("third")]),
      message("later", [call("fourth"), result("fresh")]),
    ]).filter((row) => row.kind === "tool");
    expect(rows.map((row) => row.detail)).toEqual(["completed", "error", "pending", "completed"]);
    expect(rows.map((row) => JSON.parse(row.payload!).result?.content)).toEqual(["initial", "failure", undefined, "fresh"]);
  });

  it("同批重号反序回执带有独立轨迹键，结果与耗时均取对应的调用实例", () => {
    const rows = callTraceRows([message("one", [
      call("a", "one"), call("b", "two"),
      { ...result("failure", true, "two"), durationMs: 7 },
      { ...result("ok", false, "one"), durationMs: 12 },
    ])]);
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    expect(rows.slice(1).map((row) => row.detail)).toEqual(["completed · 12 ms", "error · 7 ms"]);
    expect(rows.slice(1).map((row) => JSON.parse(row.payload!).result.content)).toEqual(["ok", "failure"]);
  });

  it("仅接收紧邻的旧式纯结果块，用户提问和下一条助手消息均为边界", () => {
    const rows = callTraceRows([
      message("first", [call("a"), call("b")]),
      message("a", [result("first")], "user"),
      message("b", [result("second", true)], "user"),
      message("retry", [call("c")]),
      message("prompt", [{ type: "text", text: "new prompt" }], "user"),
      message("orphan", [result("unrelated")], "user"),
    ]).filter((row) => row.kind === "tool");
    expect(rows.map((row) => JSON.parse(row.payload!).result?.content)).toEqual(["first", "second", undefined]);
  });

  it("实况发生重号却没有实例编号时，不借用其他调用的回执", () => {
    const rows = callTraceRows([{ ...message("live", [call("a"), call("b"), result("x"), result("y")]), streaming: true }]);
    expect(rows.slice(1).map((row) => row.detail)).toEqual(["pending", "pending"]);
    expect(rows.slice(1).map((row) => JSON.parse(row.payload!).result)).toEqual([undefined, undefined]);
  });

  it("projects model completion and the complete tool invocation", () => {
    const messages: ChatMessage[] = [{
      id: "a1",
      role: "assistant",
      createdAt: 100,
      completion: { finishReason: "stop", aborted: false, modelId: "model-a", usage: { totalTokens: 12 } },
      parts: [
        { type: "toolCall", id: "c1", toolName: "read", args: { secret: "hidden" } },
        { type: "toolResult", toolCallId: "c1", content: "body", isError: false, durationMs: 9 },
      ],
    }];
    const rows = callTraceRows(messages);
    expect(rows.map((row) => [row.kind, row.title, row.detail])).toEqual([
      ["turn", "model-a", "stop · 12 tokens"],
      ["tool", "read", "completed · 9 ms"],
    ]);
    expect(rows[1]).toMatchObject({
      payload: JSON.stringify({
        args: { secret: "hidden" },
        result: { content: "body", isError: false, durationMs: 9 },
      }, null, 2),
    });
  });
});
