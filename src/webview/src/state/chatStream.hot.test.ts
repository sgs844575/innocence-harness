import { expect, it } from "vitest";
import type { ChatMessage, ChatPermissionEvent, MessagePart } from "../../../shared/ipc";
import { initialChatStreamState, reduceChatStream } from "./chatStream";

const message = (id: string, role: ChatMessage["role"] = "assistant"): ChatMessage =>
  ({ id, role, createdAt: 1, parts: [] });
const delta = (messageId: string, delta = "x") => ({ type: "delta" as const, messageId, delta, at: 3 });

it.each([20, 200, 1_000])("%i 条消息中重复更新同一回复，不重复读取全量历史编号", count => {
  let reads = 0;
  const history = Array.from({ length: count - 1 }, (_, i) => ({
    ...message("", i % 2 ? "user" : "assistant"),
    get id() { reads++; return "old-" + i; },
  }));
  const calls: MessagePart[] = Array.from({ length: 100 }, (_, i) => ({
    type: "toolCall", id: "call-" + i, toolName: "Read", args: { path: i + ".ts" },
  }));
  const assistant = { ...message("current"), parts: calls, streaming: true };
  const source = [...history, assistant];
  Object.freeze(source);
  Object.freeze(calls);
  let state = reduceChatStream(initialChatStreamState, { type: "load", messages: source });
  reads = 0;
  for (let i = 0; i < 900; i++) {
    state = reduceChatStream(state, {
      type: i % 150 < 30 ? "thinking" : "delta", messageId: "current", delta: "x", at: i,
    });
  }
  expect(reads).toBeLessThanOrEqual(history.length * 2);
  expect(history.every((item, i) => state.messages[i] === item)).toBe(true);
  const parts = state.messages.at(-1)!.parts;
  expect(calls.every((part, i) => parts[i] === part)).toBe(true);
  for (let i = 0; i < 6; i++) {
    expect(parts[100 + 2 * i]).toEqual({ type: "thinking", text: "x".repeat(30) });
    expect(parts[101 + 2 * i]).toEqual({ type: "text", text: "x".repeat(120) });
  }
  expect(parts).toHaveLength(112);
  expect(assistant.parts).toHaveLength(100);
});

it("排队和同时流入的助手编号交替、同号旧消息、重新加载和重发不复用错误位置", () => {
  const queued = message("queued", "user");
  const first = message("a"), second = message("b");
  let state = reduceChatStream(initialChatStreamState, { type: "load", messages: [first, second, message("a"), queued] });
  state = reduceChatStream(state, delta("a", "A"));
  state = reduceChatStream(state, { type: "thinking", messageId: "b", delta: "B", at: 3 });
  state = reduceChatStream(state, delta("a", "C"));
  expect(state.messages.map(row => row.parts)).toEqual([
    [{ type: "text", text: "AC" }], [{ type: "thinking", text: "B" }], [{ type: "text", text: "AC" }], [],
  ]);
  const tool = { type: "toolCall" as const, id: "tool", toolName: "Read", args: {} };
  state = reduceChatStream(state, { type: "tool", messageId: "a", at: 9, part: tool });
  expect(state.messages[0]!.parts.at(-1)).toBe(tool);
  expect(state.messages[2]!.parts.at(-1)).toBe(tool);
  state = reduceChatStream(state, { type: "done", messageId: "a" });
  expect(state.streaming).toBe(true);
  expect(state.messages.map(m => m.streaming)).toEqual([false, true, false, undefined]);
  expect(state.messages[3]).toBe(queued);
  state = reduceChatStream(state, { type: "reset" });
  expect(state).toBe(initialChatStreamState);
  state = reduceChatStream(state, { type: "load-history", messages: [second, first] });
  state = reduceChatStream(state, delta("a", "Loaded"));
  expect(state.messages[0]).toBe(second);
  expect(state.messages[1]!.parts).toEqual([{ type: "text", text: "Loaded" }]);
  state = reduceChatStream(state, { type: "resend-local", messageId: "b", message: queued });
  state = reduceChatStream(state, delta("a", "New"));
  expect(state.messages[0]).toBe(queued);
  expect(state.messages[1]!.parts).toEqual([{ type: "text", text: "New" }]);
});

it("无变化的增量和落后核对保留状态，独立请求的卡片和编辑稿不受助手结束影响", () => {
  const card: ChatPermissionEvent = {
    sessionId: "owner", messageId: "active", requestId: "proof", toolName: "Read", args: {},
    resource: { action: "read", kind: "path", scope: "readme" },
  };
  let state = reduceChatStream(initialChatStreamState, delta("active", "Answer"));
  state = reduceChatStream(state, { type: "permission", event: card });
  state = reduceChatStream(state, { type: "permission-note", requestId: "proof", note: "Draft" });
  expect(reduceChatStream(state, delta("active", ""))).toBe(state);
  expect(reduceChatStream(state, { type: "confirm-reply", message: message("inactive") })).toBe(state);
  expect(reduceChatStream(state, { type: "confirm-reply", message: message("active") })).toBe(state);
  const ended = reduceChatStream(state, { type: "done", messageId: "active", independentRequests: true });
  expect(ended.pendingPermissions).toBe(state.pendingPermissions);
  expect(ended.permissionNotes).toBe(state.permissionNotes);
  expect(ended.permissionDenialOpen).toBe(state.permissionDenialOpen);
  expect(ended.permission).toBe(card);
  expect(ended.streaming).toBe(false);
});
