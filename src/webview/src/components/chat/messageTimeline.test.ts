import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, MessagePart, ChatPermissionEvent } from "../../../../shared/ipc";
import * as pairing from "../../../../shared/toolPairing";
import { messageTimeline, projectMessage } from "./messageTimeline";
import { turnSummary } from "./responseSummaryModel";
import { groupToolRows, streamDisplayFromSettings, type StreamDisplayOptions } from "./toolGrouping";

const call = (invocationId: string, toolName = "Read"): MessagePart =>
  ({ type: "toolCall", id: "id", invocationId, toolName, args: { path: "file" } });
const result = (invocationId: string): MessagePart =>
  ({ type: "toolResult", toolCallId: "id", invocationId, content: "answer " + invocationId, isError: false });
const message = (parts: MessagePart[]): ChatMessage =>
  ({ id: "message", role: "assistant", createdAt: 1, parts, completion: { finishReason: "stop", aborted: false } });
const hidden = { ...streamDisplayFromSettings(undefined), showTodos: false, showThinking: false };
afterEach(() => vi.restoreAllMocks());
const visible = (parts: MessagePart[]) => messageTimeline(message(parts), hidden).segments.map(
  part => part.kind === "tools" ? part.rows.map(row => row.invocationId) : part.text);

describe("可见操作时间线", () => {
  it("先关联整条消息，再忽略空白与不可见思考；回执迟到不截断正文", () => {
    const input = message([
      { type: "thinking", text: "  " }, call("a"), { type: "thinking", text: "first" },
      call("b"), { type: "thinking", text: "second" }, call("c"), { type: "text", text: "   " }, call("d"),
      result("d"), result("b"), { type: "text", text: "Final" }, result("a"), result("c"), { type: "text", text: " answer" },
    ]);
    const original = structuredClone(input);
    const timeline = messageTimeline(input, hidden);
    expect(timeline.segments).toMatchObject([
      { kind: "tools", rows: [{ resultText: "answer a" }] },
      { kind: "thinking", text: "first" },
      { kind: "tools", rows: [{ resultText: "answer b" }, { resultText: "answer c" }, { resultText: "answer d" }] },
      { kind: "text", text: "Final answer" },
    ]);
    expect(turnSummary(input, timeline)?.conclusionIndex).toBe(3);
    expect(input).toEqual(original);
  });

  it("隐藏待办保留分隔而不产生空段。可见正文、思考和任务不跨越", () => {
    expect(visible([call("a"), call("t", "TodoWrite"), call("b"), call("c"),
      { type: "text", text: "text" }, call("d"), { type: "thinking", text: "think" }, call("e"),
      call("f", "Task"), call("g"), call("z", "TodoWrite")])).toEqual([
        ["a"], ["b", "c"], "text", ["d"], "think", ["e", "f", "g"],
      ]);
    expect(visible([call("t", "TodoWrite")])).toEqual([]);
  });

  it("仅将所属轨迹上的待审批实例独立展示，不借同名或其他子轨迹的审批", () => {
    const permissions = [
      { origin: { kind: "subagent", childId: "child" }, invocationId: "b" },
      { origin: { kind: "main" }, invocationId: "d" },
      { invocationId: " " }, {},
    ].map(event => ({ ...event, sessionId: "session", messageId: "message" })) as ChatPermissionEvent[];
    const scope = { sessionId: "session", permissions };
    const main = streamDisplayFromSettings(null, scope);
    expect(main.pendingByMessage?.get("message")).toEqual(new Set(["d"]));
    expect(streamDisplayFromSettings(null, { ...scope, childId: "child" }).pendingInvocations).toEqual(new Set(["b"]));
    const input = { ...message(["a", "b", "c", "d", "e"].map(id => call(id))), streaming: true };
    const { rows } = messageTimeline(input, main);
    expect(groupToolRows(rows, main.grouping).map(item => item.kind)).toEqual(["group", "row", "row"]);
  });

  it("15 条操作投影为四组，保留全量顺序、回执和原统计", () => {
    const tools = ["Read", "Glob", "Grep", "Read", "Grep", "Read", "Edit", "Write", "Edit",
      "Bash", "Bash", "Bash", "Bash", "mcp__one__read", "mcp__one__read"];
    const input = message([...tools.map((name, i) => call(String(i), name)),
      ...tools.map((_, i) => result(String(i))).reverse(), { type: "text", text: "done" }]);
    const timeline = messageTimeline(input, hidden);
    const items = groupToolRows(timeline.rows, hidden.grouping);
    expect(items.map(item => item.kind === "group" && item.rows.length)).toEqual([6, 3, 4, 2]);
    expect(timeline.rows.map(row => row.resultText)).toEqual(tools.map((_, i) => "answer " + i));
    expect(turnSummary(input, timeline)).toMatchObject({ commandCount: 4, files: [{ path: "file" }] });
  });

  it("正文增量复用不可变前缀和行引用，只重新生成尾段", () => {
    const pairs = vi.spyOn(pairing, "pairToolCalls");
    const first = { ...message([call("a"), call("b"), { type: "text", text: "head" }]), streaming: true };
    const initial = projectMessage(first, hidden);
    const next = projectMessage({ ...first, parts: [...first.parts, { type: "text", text: "tail" }] }, hidden, initial.prefix);
    expect(pairs).toHaveBeenCalledOnce();
    expect(next.prefix).toBe(initial.prefix);
    expect(next.timeline.rows).toBe(initial.timeline.rows);
    expect(next.timeline.segments.slice(0, -1)).toEqual(initial.timeline.segments.slice(0, -1));
    expect(next.timeline.segments[0]).toBe(initial.timeline.segments[0]);
    expect(next.timeline.segments.at(-1)).toMatchObject({ kind: "text", text: "headtail" });
  });

  it("无工具消息不配对，流式尾段保持完整正文", () => {
    const pairs = vi.spyOn(pairing, "pairToolCalls");
    const input = { ...message([{ type: "text", text: "only text" }]), streaming: true };
    const first = projectMessage(input);
    const next = projectMessage({ ...input, parts: [...input.parts, { type: "text", text: " more" }] }, undefined, first.prefix);
    expect(pairs).not.toHaveBeenCalled();
    expect(next.timeline.rows).toEqual([]);
    expect(next.timeline.segments).toMatchObject([{ kind: "text", text: "only text more" }]);
  });

  it("调用与迟到回执之间的正文仍归并到后续增量", () => {
    const input = { ...message([call("a"), { type: "text", text: "between" }, result("a")]), streaming: true };
    const first = projectMessage(input);
    const next = projectMessage({ ...input, parts: [...input.parts, { type: "text", text: "tail" }] }, undefined, first.prefix);
    expect(next.timeline.rows).toMatchObject([{ invocationId: "a", resultText: "answer a" }]);
    expect(next.timeline.segments).toMatchObject([
      { kind: "tools", rows: [{ invocationId: "a" }] }, { kind: "text", text: "betweentail" },
    ]);
  });

  it("权限边界、调用、回执、显示偏好和完成态都使前缀失效", () => {
    const input = { ...message([call("a"), call("b"), result("a"), { type: "text", text: "end" }]), streaming: true };
    const first = projectMessage(input, hidden);
    const requests = [{ sessionId: "session", messageId: input.id, invocationId: "b" }] as ChatPermissionEvent[];
    const options = streamDisplayFromSettings(null, { sessionId: "session", permissions: requests });
    const changes: Array<[ChatMessage, StreamDisplayOptions]> = [
      [{ ...input, parts: [call("a"), call("b"), result("a"), { type: "text", text: "end" }] }, hidden],
      [{ ...input, parts: [call("a"), call("b"), result("a"), result("b"), { type: "text", text: "end" }] }, hidden],
      [input, options],
      [input, { ...hidden, showTodos: true }],
      [{ ...input, streaming: false }, hidden],
    ];
    const pairs = vi.spyOn(pairing, "pairToolCalls");
    for (const [changed, stream] of changes) {
      const next = projectMessage(changed, stream, first.prefix);
      expect(next.prefix).not.toBe(first.prefix);
    }
    expect(pairs).toHaveBeenCalledTimes(changes.length);
  });
});
