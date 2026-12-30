// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatMessage, ChatPermissionEvent, ChatQuestionEvent, InnocenceCodeApi, PermissionOrigin } from "../../../shared/ipc";
import { PermissionRequestLifecycle } from "../state/permissionRequestLifecycle";
import { useRunDisplay } from "../state/useRunDisplay";
import { createT } from "../lib/i18n";
import { AuxChatView } from "./AuxChatView";
import { ChatView } from "./ChatView";
import { messageTimeline } from "./chat/messageTimeline";
import { streamDisplayFromSettings } from "./chat/toolGrouping";

const t = createT("en-US");
const sessionId = "owner";
const messageId = "message";
const main: PermissionOrigin = { kind: "main" };
const background: PermissionOrigin = { kind: "background", routeId: "main" };
const child: PermissionOrigin = { kind: "subagent", childId: "child" };
const name = "mcp__docs__find";
const transcript = (id = messageId): ChatMessage => ({
  id, role: "assistant", createdAt: 10, streaming: true,
  parts: ["one", "two"].map(invocationId => ({ type: "toolCall", id: "same", invocationId, toolName: name, args: {} })),
});
function question(patch: Partial<ChatQuestionEvent> = {}): ChatQuestionEvent {
  return {
    sessionId, messageId, requestId: "q", origin: main, kind: "question", toolName: "ask_user", invocationId: "two",
    extension: { connectionId: "docs", service: "Catalog" },
    questions: [{ question: "Choose a record", options: [{ label: "Sample" }] }], ...patch,
  };
}
function permission(patch: Partial<ChatPermissionEvent> = {}): ChatPermissionEvent {
  return {
    sessionId, messageId, requestId: "p", origin: main, toolName: name, invocationId: "one", args: {},
    resource: { kind: "path", action: "read", scope: "docs" }, ...patch,
  };
}

const scroll = Element.prototype.scrollTo;
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Element.prototype.scrollTo = scroll;
});

it.each([main, background])("正文 $kind 的多个待处理操作各自独立，旧轮与已结清调用不借新卡", origin => {
  const requests = [permission({ origin }), permission({ origin, requestId: "extra", invocationId: "third" })];
  const stream = streamDisplayFromSettings(null, { sessionId, permissions: requests, question: question({ origin }) });
  const current = transcript();
  current.parts.push({ type: "toolCall", id: "third", invocationId: "third", toolName: name, args: {} });
  expect(messageTimeline(current, stream).rows.map(r => r.standalone)).toEqual([true, true, true]);
  expect(messageTimeline(transcript("older"), stream).rows.some(r => r.standalone)).toBe(false);
  current.parts.push({ type: "toolResult", invocationId: "two", toolCallId: "same", content: "found", isError: false });
  expect(messageTimeline(current, stream).rows[1]!.standalone).not.toBe(true);
});

it("缺真实扩展调用编号、旧提问、构建授权、队友与其他会话不能在正文制造边界", () => {
  for (const patch of [
    { extension: undefined }, { kind: "authorization" }, { kind: undefined },
    { invocationId: " " }, { invocationId: " two" }, { invocationId: undefined },
    { sessionId: "wrong" }, { messageId: "" }, { messageId: "wrong" }, { origin: undefined },
    { origin: { kind: "teammate" } }, { origin: child },
  ] satisfies Partial<ChatQuestionEvent>[]) {
    const stream = streamDisplayFromSettings(null, {
      sessionId, question: question(patch), permissions: [
        permission({ origin: child }), permission({ sessionId: "wrong" }), permission({ messageId: "old" }),
        permission({ origin: { kind: "teammate" } }),
      ],
    });
    expect(messageTimeline(transcript(), stream).rows.some(r => r.standalone)).toBe(false);
  }
});

it("主聊天只展开所属的真实工具调用，保留原问题卡，不触发回答或授权", () => {
  Element.prototype.scrollTo = vi.fn();
  const answer = vi.fn(), approve = vi.fn();
  render(<ChatView
    t={t} sessionId={sessionId} messages={[transcript("old"), transcript()]} streaming
    pendingPermissions={[]} question={question()} settings={null}
    onPatchSettings={vi.fn()} onSend={vi.fn()} onEditResend={vi.fn()} onStop={vi.fn()}
    onPermissionRespond={approve} onQuestionRespond={answer}
    activity={{ todos: { done: 0, total: 0 }, runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false } }}
    runsDetail={{ running: [], finished: [] }} turnStartedAt={1} onOpenDockTab={vi.fn()} />);
  expect(screen.getAllByTestId("tool-group-toggle")).toHaveLength(1);
  expect(screen.getAllByTestId("tool-row-toggle")).toHaveLength(2);
  expect(screen.getByText("Choose a record")).toBeVisible();
  expect(answer).not.toHaveBeenCalled();
  expect(approve).not.toHaveBeenCalled();
});

function setup(origin: PermissionOrigin) {
  const owner = new PermissionRequestLifecycle();
  const noop = () => () => {};
  let publish!: (value: ChatQuestionEvent) => void;
  let settle!: (value: { sessionId: string; requestId: string }) => void;
  const bridge = {
    listMessages: async () => [transcript("old"), transcript()],
    chatPendingPermissions: async () => [],
    listPendingQuestions: vi.fn(async () => [question({ origin })]),
    queryContextUsage: async () => null,
    respondChatPermission: vi.fn(), respondChatQuestion: vi.fn(),
    onChatPermission: noop, onChatPermissionSettled: noop, onChatDelta: noop, onChatThinking: noop,
    onChatDone: noop, onChatError: noop, onChatContextUsage: noop, onChatTool: noop,
    onChatQuestion: (notify) => { publish = notify; return () => {}; },
    onChatQuestionSettled: (notify) => { settle = notify; return () => {}; },
    listAgentModes: async () => [], onPluginsChanged: noop,
  } satisfies Partial<InnocenceCodeApi>;
  vi.stubGlobal("innocencecode", bridge);
  const panel = render(<AuxChatView t={t} settings={null} onError={vi.fn()} onPatchSettings={vi.fn()}
    sessionId={sessionId} permissionLifecycle={owner} />);
  return { owner, panel, bridge, publish, settle };
}

it("辅助对话的扩展提问回放和结清只影响自己的消息，未决期间保留原卡", async () => {
  const { owner, settle, bridge } = setup(main);
  await screen.findByText("Choose a record");
  expect(screen.getAllByTestId("tool-group-toggle")).toHaveLength(1);
  expect(screen.getAllByTestId("tool-row-toggle")).toHaveLength(2);
  act(() => settle({ sessionId, requestId: "q" }));
  await waitFor(() => expect(screen.getAllByTestId("tool-group-toggle")).toHaveLength(2));
  expect(bridge.respondChatQuestion).not.toHaveBeenCalled();
  owner.dispose();
});

it("同会话子代理提问与权限分别订阅，迟到的旧卡结清不会复用或移除新卡", async () => {
  const { owner, settle, publish, bridge, panel } = setup(child);
  const selected = { parentSessionId: sessionId, childId: "child" };
  const view = renderHook((scope: typeof selected) => useRunDisplay(null, scope, owner), { initialProps: selected });
  await screen.findByText("Choose a record");
  await waitFor(() => expect(view.result.current.pendingInvocations).toEqual(new Set(["two"])));
  expect(screen.getAllByTestId("tool-group-toggle")).toHaveLength(2);
  expect(owner.requestCount).toBe(0);
  act(() => owner.upsert(sessionId, permission({ origin: child })));
  expect(view.result.current.pendingInvocations).toEqual(new Set(["one", "two"]));
  view.rerender({ ...selected, childId: "another" });
  expect(view.result.current.pendingInvocations).toBeUndefined();
  view.rerender({ ...selected, parentSessionId: "other" });
  expect(view.result.current.pendingInvocations).toBeUndefined();
  view.rerender(selected);
  act(() => {
    publish(question({ origin: child, requestId: "next", invocationId: "third" }));
    settle({ sessionId, requestId: "q" });
  });
  expect(view.result.current.pendingInvocations).toEqual(new Set(["one", "third"]));
  act(() => owner.settle(sessionId, "p"));
  expect(view.result.current.pendingInvocations).toEqual(new Set(["third"]));
  act(() => settle({ sessionId, requestId: "next" }));
  expect(view.result.current.pendingInvocations).toBeUndefined();
  act(() => publish(question({ origin: child, requestId: "again" })));
  expect(view.result.current.pendingInvocations).toEqual(new Set(["two"]));
  panel.unmount();
  expect(view.result.current.pendingInvocations).toBeUndefined();
  expect(bridge.listPendingQuestions).toHaveBeenCalledOnce();
  expect(bridge.respondChatQuestion).not.toHaveBeenCalled();
  expect(bridge.respondChatPermission).not.toHaveBeenCalled();
  owner.dispose();
});
