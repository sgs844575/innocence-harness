import { describe, expect, it } from "vitest";
import type { ChatMessage, MessagePart, ChatPermissionEvent } from "../../../../shared/ipc";
import { messageTimeline } from "./messageTimeline";
import { turnSummary } from "./responseSummaryModel";
import { groupToolRows, streamDisplayFromSettings } from "./toolGrouping";

const call = (invocationId: string, toolName = "Read"): MessagePart =>
  ({ type: "toolCall", id: "id", invocationId, toolName, args: { path: "file" } });
const result = (invocationId: string): MessagePart =>
  ({ type: "toolResult", toolCallId: "id", invocationId, content: "answer " + invocationId, isError: false });
const message = (parts: MessagePart[]): ChatMessage =>
  ({ id: "message", role: "assistant", createdAt: 1, parts, completion: { finishReason: "stop", aborted: false } });
const hidden = { ...streamDisplayFromSettings(undefined), showTodos: false, showThinking: false };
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
});
