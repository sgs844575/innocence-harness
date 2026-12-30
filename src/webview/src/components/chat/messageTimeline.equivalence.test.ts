import { describe, expect, it } from "vitest";
import type { ChatMessage, ChatPermissionEvent, MessagePart } from "../../../../shared/ipc";
import { appendText } from "../../../../shared/ipc";
import { messageTimeline, projectMessage } from "./messageTimeline";
import { streamDisplayFromSettings, type StreamDisplayOptions } from "./toolGrouping";

// 独立验收 oracle：前缀复用（projectMessage）产出的可见时间线必须与不复用
// （messageTimeline）逐字段一致——性能优化不得改变任何显示结果（B5-3）。
// 覆盖流式增长、追加调用、迟到/乱序/缺失回执、pending 变化、分组与思考/todo/
// aggregate 偏好、完成态；主会话口径。辅助对话与子代理轨迹复用同一投影管线。

const call = (invocationId: string, toolName = "Read"): MessagePart =>
  ({ type: "toolCall", id: "id-" + invocationId, invocationId, toolName, args: { path: invocationId + ".ts" } });
const result = (invocationId: string, isError = false): MessagePart =>
  ({ type: "toolResult", toolCallId: "id-" + invocationId, invocationId, content: "answer " + invocationId, isError });
const text = (value: string): MessagePart => ({ type: "text", text: value });
const thinking = (value: string): MessagePart => ({ type: "thinking", text: value });
const assistant = (parts: MessagePart[], streaming = true): ChatMessage =>
  ({ id: "message", role: "assistant", createdAt: 1, parts, streaming });

const base = streamDisplayFromSettings(null);
const hidden = { ...base, showThinking: false, showTodos: false };

/** 无论是否携带上一次前缀，投影结果都必须等于从头重算的 messageTimeline。 */
function expectSame(message: ChatMessage, stream: StreamDisplayOptions | undefined, previous?: ReturnType<typeof projectMessage>["prefix"]) {
  const projection = projectMessage(message, stream, previous);
  const fresh = messageTimeline(message, stream);
  expect(projection.timeline.rows).toEqual(fresh.rows);
  expect(projection.timeline.segments).toEqual(fresh.segments);
  return projection;
}

describe("前缀复用与不复用的显示等价", () => {
  it("流式逐步增长（正文/思考/调用/迟到乱序回执）每一步都与重算一致", () => {
    // 一份真实交错序列：正文起头 → 调用 a → 思考 → 调用 b → a 回执迟到 →
    // 正文夹在调用与回执之间 → b 回执 → 继续正文 → 追加调用 c（无回执）。
    const snapshots: MessagePart[][] = [
      [text("head")],
      [text("head"), call("a")],
      [text("head"), call("a"), thinking("decided")],
      [text("head"), call("a"), thinking("decided"), call("b")],
      [text("head"), call("a"), thinking("decided"), call("b"), text("between")],
      [text("head"), call("a"), thinking("decided"), call("b"), text("between"), result("a")],
      [text("head"), call("a"), thinking("decided"), call("b"), text("between"), result("a"), text("tail")],
      [text("head"), call("a"), thinking("decided"), call("b"), text("between"), result("a"), text("tail"), result("b")],
      [text("head"), call("a"), thinking("decided"), call("b"), text("between"), result("a"), text("tail"), result("b"), call("c")],
    ];
    let previous: ReturnType<typeof projectMessage>["prefix"];
    for (const parts of snapshots) {
      previous = expectSame(assistant(parts), base, previous).prefix;
    }
    // 完成态：无回执的 c 显示缺失结果，仍与重算一致。
    expectSame(assistant(snapshots.at(-1)!, false), base, previous);
  });

  it("正文增量走 appendText 归并，复用前缀时尾段与重算一致", () => {
    let message = assistant([call("a"), result("a"), text("start")]);
    let previous = expectSame(message, base).prefix;
    for (const chunk of [" more", " text", "\n\nsecond para", " 尾"]) {
      message = { ...message, parts: appendText(message.parts, chunk) };
      previous = expectSame(message, base, previous).prefix;
    }
  });

  it("pending 权限集合变化后，独立行边界与重算一致（含撤销）", () => {
    const parts = [call("a"), call("b"), call("c"), result("a")];
    const message = assistant(parts);
    const withPending = (ids: string[]): StreamDisplayOptions => {
      const permissions = ids.map(invocationId => ({
        sessionId: "session", messageId: "message", invocationId, origin: { kind: "main" },
      })) as ChatPermissionEvent[];
      return streamDisplayFromSettings(null, { sessionId: "session", permissions });
    };
    let previous = expectSame(message, base).prefix;
    previous = expectSame(message, withPending(["b"]), previous).prefix;
    previous = expectSame(message, withPending(["b", "c"]), previous).prefix;
    previous = expectSame(message, withPending(["c"]), previous).prefix;
    previous = expectSame(message, base, previous).prefix;
    expect(previous).toBeDefined();
  });

  it.each([
    ["showThinking 开", { ...base, showThinking: true }],
    ["showThinking 关", { ...base, showThinking: false }],
    ["showTodos 开", { ...base, showTodos: true }],
    ["showTodos 关", { ...base, showTodos: false }],
    ["explore 分组关", { ...base, grouping: { ...base.grouping, explore: false } }],
    ["terminal 分组关", { ...base, grouping: { ...base.grouping, terminal: false } }],
    ["changes 分组关", { ...base, grouping: { ...base.grouping, changes: false } }],
    ["repeated 分组关", { ...base, grouping: { ...base.grouping, repeated: false } }],
    ["aggregate 开", { ...base, aggregateResponse: true }],
    ["aggregate 关", { ...base, aggregateResponse: false }],
    ["全隐", hidden],
  ])("显示偏好 %s 下复用前缀仍与重算一致", (_name, stream) => {
    const parts: MessagePart[] = [
      thinking("first"), call("a"), call("b", "Glob"), text("mid"),
      call("t", "TodoWrite"), call("c", "Bash"), result("b"), call("d", "Edit"),
      result("a"), text("end"), call("e", "mcp__x__read"), call("f", "mcp__x__read"),
    ];
    const message = assistant(parts);
    // 先用默认偏好建立前缀，再切换到目标偏好——必须触发失效并重算到一致。
    const seeded = expectSame(message, base).prefix;
    expectSame(message, stream as StreamDisplayOptions, seeded);
    // 同偏好下继续增长正文，仍一致。
    const grown = { ...message, parts: appendText(message.parts, " tail") };
    const next = expectSame(grown, stream as StreamDisplayOptions, seeded).prefix;
    expectSame({ ...grown, streaming: false }, stream as StreamDisplayOptions, next);
  });

  it("回执缺失（tool.result.missing）与错误回执在复用与重算下表现一致", () => {
    const parts = [call("a"), call("b"), result("a", true), text("after error")];
    const message = assistant(parts);
    const seeded = expectSame(message, base).prefix;
    // b 永远没有回执：完成态应显示缺失，且与重算一致。
    expectSame(assistant(parts, false), base, seeded);
    // 追加 b 的迟到回执后再次一致。
    const late = assistant([...parts, result("b")], false);
    expectSame(late, base, seeded);
  });

  it("连续 100 次调用的长流式，逐条追加回执时复用前缀始终与重算一致", () => {
    const ids = Array.from({ length: 100 }, (_, i) => String(i));
    let parts: MessagePart[] = ids.map(id => call(id));
    let message = assistant(parts);
    let previous = expectSame(message, base).prefix;
    // 乱序回执：逆序逐条到达，每步都比对。
    for (const id of [...ids].reverse()) {
      parts = [...parts, result(id)];
      message = assistant(parts);
      previous = expectSame(message, base, previous).prefix;
    }
    expectSame(assistant(parts, false), base, previous);
  });
});