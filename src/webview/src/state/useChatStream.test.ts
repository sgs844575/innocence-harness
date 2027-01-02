// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AttachmentPart,
  ChatAutomationStartedEvent,
  ChatContextUsageSnapshot,
  ChatMessage,
  ChatPermissionEvent,
  InnocenceCodeApi,
  PermissionResult,
} from "../../../shared/ipc";
import { useChatStream } from "./useChatStream";
import { PermissionRequestLifecycle } from "./permissionRequestLifecycle";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function permission(requestId: string, sessionId = "s1"): ChatPermissionEvent {
  return {
    sessionId,
    messageId: `m-${requestId}`,
    requestId,
    toolName: "Read",
    args: { path: "docs/guide.md" },
    resource: { kind: "path", action: "read", scope: "docs/guide.md" },
  };
}

const bridge = {
  listMessages: vi.fn(),
  listPendingQuestions: vi.fn(),
  queryContextUsage: vi.fn(),
  chatPendingPermissions: vi.fn(),
  sendMessage: vi.fn(),
  resendMessage: vi.fn(),
  stopMessage: vi.fn(),
  respondChatPermission: vi.fn(),
  respondChatQuestion: vi.fn(),
  onChatDelta: vi.fn(),
  onChatThinking: vi.fn(),
  onChatTool: vi.fn(),
  onChatDone: vi.fn(),
  onChatError: vi.fn(),
  onChatContextUsage: vi.fn(),
  onChatPermission: vi.fn(),
  onChatQuestion: vi.fn(),
  onChatQuestionSettled: vi.fn(),
  onChatPermissionSettled: vi.fn(),
};
const subscribers = new Map<string, (event: ChatPermissionEvent) => void>();
function installBridge(): void {
  window.innocencecode = bridge as unknown as InnocenceCodeApi;
}

function emitPermission(event: ChatPermissionEvent): void {
  act(() => subscribers.forEach((notify) => notify(event)));
}

const localOwners: PermissionRequestLifecycle[] = [];
function ownerForTest(): PermissionRequestLifecycle {
  const owner = new PermissionRequestLifecycle();
  localOwners.push(owner);
  return owner;
}

function mount(activeId: string | null = "s1", permissionLifecycle?: PermissionRequestLifecycle) {
  const ensureSessionForSend = vi.fn(async () => activeId ?? "created");
  const onError = vi.fn();
  const rendered = renderHook(
    ({ id }) => useChatStream({ activeId: id, permissionLifecycle, ensureSessionForSend, onError }),
    { initialProps: { id: activeId } },
  );
  return { ...rendered, ensureSessionForSend, onError };
}

beforeEach(() => {
  vi.clearAllMocks();
  subscribers.clear();
  bridge.listMessages.mockReset().mockResolvedValue([]);
  bridge.resendMessage.mockReset();
  bridge.listPendingQuestions.mockResolvedValue([]);
  bridge.queryContextUsage.mockReset().mockResolvedValue(null);
  bridge.chatPendingPermissions.mockResolvedValue([]);
  bridge.onChatDelta.mockReturnValue(() => {});
  bridge.onChatThinking.mockReturnValue(() => {});
  bridge.onChatTool.mockReturnValue(() => {});
  bridge.onChatDone.mockReturnValue(() => {});
  bridge.onChatError.mockReturnValue(() => {});
  bridge.onChatContextUsage.mockReturnValue(() => {});
  bridge.onChatQuestion.mockReturnValue(() => {});
  bridge.onChatQuestionSettled.mockReturnValue(() => {});
  bridge.onChatPermission.mockImplementation((notify: (event: ChatPermissionEvent) => void) => {
    subscribers.set("main", notify);
    return () => subscribers.delete("main");
  });
  installBridge();
});

afterEach(() => {
  cleanup();
  delete (window as { innocencecode?: unknown }).innocencecode;
  bridge.chatPendingPermissions = vi.fn();
  bridge.onChatPermissionSettled = vi.fn();
  localOwners.splice(0).forEach((owner) => owner.dispose());
});

describe("手动自动化消息同步", () => {
  const event: ChatAutomationStartedEvent = {
    sessionId: "s1", index: 1,
    prompt: { id: "auto-u", role: "user", parts: [{ type: "text", text: "Check status." }], createdAt: 2 },
    assistant: { id: "auto-a", role: "assistant", parts: [], createdAt: 3, streaming: true },
  };
  const old: ChatMessage = { id: "old", role: "assistant", parts: [{ type: "text", text: "Old." }], createdAt: 1 };
  function observe() {
    const off = vi.fn();
    const subscribe = vi.fn<InnocenceCodeApi["onChatAutomationStarted"]>(() => off);
    window.innocencecode = { ...window.innocencecode, onChatAutomationStarted: subscribe };
    const mounted = mount();
    expect(subscribe).toHaveBeenCalledOnce();
    return { ...mounted, started: subscribe.mock.calls[0]![0], off };
  }

  const reply = { sessionId: "s1", messageId: "auto-a" };
  const completion = { finishReason: "stop" as const, aborted: false };
  const finished: ChatMessage = {
    ...event.assistant, streaming: false, parts: [{ type: "text", text: "Full reply." }],
  };

  it("核对终答期间紧随完成通知到达的错误仍附在正确正文之后", async () => {
    const delayed = deferred<ChatMessage[]>();
    const refresh = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise).mockReturnValueOnce(refresh.promise);
    const { result } = observe();
    act(() => bridge.onChatDelta.mock.calls[0]![0]({ ...reply, delta: "Yes." }));
    await act(async () => delayed.resolve([{ ...event.assistant, parts: [{ type: "text", text: "Yes." }] }]));
    act(() => {
      bridge.onChatDone.mock.calls[0]![0]({ ...reply, completion });
      bridge.onChatError.mock.calls[0]![0]({ ...reply, error: "failed" });
    });
    await act(async () => refresh.resolve([{ ...finished, parts: [{ type: "text", text: "Yes.Yes." }] }]));
    expect(result.current.messages[0]).toMatchObject({
      parts: [{ text: "Yes.Yes.\n\n⚠ failed" }], completion, streamFailed: true, streaming: false,
    });
    expect(bridge.listMessages).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])("核对终答时按唯一的调用与实例编号保留实时预审信息（回读前结束 %s）", async (early) => {
    const delayed = deferred<ChatMessage[]>();
    const head = { type: "text" as const, text: "Before." };
    const call = { type: "toolCall" as const, id: "x", invocationId: "key", toolName: "Read", args: {} };
    const output = { type: "toolResult" as const, toolCallId: "x", invocationId: "key", content: "OK", isError: false };
    const precheck = { decision: "allow" as const, reason: "Read only." };
    const parts = [head, call, output, { type: "text" as const, text: "After." }];
    bridge.listMessages.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce([{ ...finished, parts }]);
    const { result } = observe();
    const done = () => bridge.onChatDone.mock.calls[0]![0]({ ...reply, completion });
    act(() => {
      bridge.onChatTool.mock.calls[0]![0]({ ...reply, part: call });
      bridge.onChatTool.mock.calls[0]![0]({ ...reply, part: { ...output, precheck } });
      bridge.onChatDelta.mock.calls[0]![0]({ ...reply, delta: "After." });
      if (early) done();
    });
    await act(async () => delayed.resolve([{ ...event.assistant, parts: [call] }]));
    if (!early) await act(async () => { done(); });
    expect(result.current.messages[0]?.parts).toEqual([head, call, { ...output, precheck }, parts[3]]);
    expect(output).not.toHaveProperty("precheck");
  });

  it.each(["text", "thinking"] as const)("回读尾部 %s 仍在增长时不重复中间工具，终答保留预审", async (type) => {
    const delayed = deferred<ChatMessage[]>();
    const head = { type: "thinking" as const, text: "Base early" };
    const call = { type: "toolCall" as const, id: "x", invocationId: "key", toolName: "Read", args: {} };
    const output = { type: "toolResult" as const, toolCallId: "x", invocationId: "key", content: "OK", isError: false };
    const precheck = { decision: "allow" as const, reason: "Read only." };
    const tail = { type, text: "ab" };
    bridge.listMessages.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce([
      { ...finished, parts: [head, call, output, tail] },
    ]);
    const { result } = observe();
    const emit = (type === "text" ? bridge.onChatDelta : bridge.onChatThinking).mock.calls[0]![0];
    act(() => {
      bridge.onChatThinking.mock.calls[0]![0]({ ...reply, delta: " early" });
      bridge.onChatTool.mock.calls[0]![0]({ ...reply, part: call });
      bridge.onChatTool.mock.calls[0]![0]({ ...reply, part: { ...output, precheck } });
      emit({ ...reply, delta: "a" });
      emit({ ...reply, delta: "b" });
    });
    await act(async () => delayed.resolve([{ ...event.assistant, parts: [head, call, output, { type, text: "a" }] }]));
    const expected = [head, call, { ...output, precheck }, tail];
    expect(result.current.messages[0]?.parts).toEqual(expected);
    await act(async () => { bridge.onChatDone.mock.calls[0]![0]({ ...reply, completion }); });
    expect(result.current.messages[0]?.parts).toEqual(expected);
  });

  it.each([true, false])("相同文本可能是实际重复的增量，终态只核对本条回复一次（重复 %s）", async (repeat) => {
    const delayed = deferred<ChatMessage[]>();
    const refresh = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise).mockReturnValueOnce(refresh.promise);
    bridge.sendMessage.mockResolvedValueOnce({ messageId: "next" });
    const { result } = observe();
    act(() => bridge.onChatDelta.mock.calls[0]![0]({ ...reply, delta: "Yes." }));
    await act(async () => delayed.resolve([old, event.prompt, { ...event.assistant, parts: [{ type: "text", text: "Yes." }] }]));
    act(() => bridge.onChatDone.mock.calls[0]![0]({ ...reply, completion }));
    await act(async () => result.current.send("Next."));
    const text = repeat ? "Yes.Yes." : "Yes.";
    await act(async () => refresh.resolve([{ ...finished, parts: [{ type: "text", text }] }]));
    expect(result.current.messages).toMatchObject([old, event.prompt, {
      id: reply.messageId, streaming: false, completion, parts: [{ type: "text", text }],
    }, { role: "user", parts: [{ text: "Next." }] }]);
    expect(result.current.streaming).toBe(true);
    expect(bridge.listMessages).toHaveBeenCalledTimes(2);
  });

  it("离开再返回同一会话不接收上次终答的迟到核对", async () => {
    const delayed = deferred<ChatMessage[]>();
    const refresh = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise).mockReturnValueOnce(refresh.promise)
      .mockResolvedValueOnce([]).mockResolvedValueOnce([event.prompt, finished]);
    const { result, rerender } = observe();
    act(() => bridge.onChatDelta.mock.calls[0]![0]({ ...reply, delta: "Yes." }));
    await act(async () => delayed.resolve([{ ...event.assistant, parts: [{ type: "text", text: "Yes." }] }]));
    act(() => bridge.onChatDone.mock.calls[0]![0]({ ...reply, completion }));
    expect(bridge.listMessages).toHaveBeenCalledTimes(2);
    rerender({ id: "s2" });
    await waitFor(() => expect(result.current.historyLoading).toBe(false));
    rerender({ id: "s1" });
    await waitFor(() => expect(result.current.messages).toEqual([event.prompt, finished]));
    await act(async () => refresh.resolve([{ ...finished, parts: [{ type: "text", text: "Old." }] }]));
    expect(result.current.messages).toEqual([event.prompt, finished]);
  });

  it.each(["prefix-", "prefix-middle-"])("进行中的历史 %s 与回读期间及之后的增量各保留一次", async (text) => {
    const delayed = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise);
    const { result } = observe();
    act(() => bridge.onChatDelta.mock.calls[0]![0]({ ...reply, delta: "middle-" }));
    await act(async () => delayed.resolve([old, event.prompt, { ...event.assistant, parts: [{ type: "text", text }] }]));
    expect(result.current.messages.at(-1)?.parts).toEqual([{ type: "text", text: "prefix-middle-" }]);
    act(() => {
      bridge.onChatDelta.mock.calls[0]![0]({ ...reply, delta: "end" });
      bridge.onChatDone.mock.calls[0]![0]({ ...reply, completion });
    });
    expect(result.current.messages).toMatchObject([old, event.prompt, {
      id: reply.messageId, parts: [{ type: "text", text: "prefix-middle-end" }], completion, streaming: false,
    }]);
  });

  it.each(["delta", "thinking"])("回读只包含首段 %s 时，合并后的实况不重复该片段", async (kind) => {
    const delayed = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise);
    const { result } = observe();
    const emit = (kind === "delta" ? bridge.onChatDelta : bridge.onChatThinking).mock.calls[0]![0];
    const type = kind === "delta" ? "text" : "thinking";
    act(() => {
      emit({ ...reply, delta: "middle-" });
      emit({ ...reply, delta: "end" });
    });
    await act(async () => delayed.resolve([{ ...event.assistant, parts: [{ type, text: "prefix-middle-" }] }]));
    expect(result.current.messages[0]?.parts).toEqual([{ type, text: "prefix-middle-end" }]);
    expect(result.current.streaming).toBe(true);
  });

  it.each([0, 1, 2, 3, 4])("回读已包含 %i 个实时片段时，思考、工具和正文不丢失或重复", async (included) => {
    const delayed = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise);
    const { result } = observe();
    const call = { type: "toolCall" as const, id: "tool", invocationId: "run", toolName: "Read", args: {} };
    const output = { type: "toolResult" as const, toolCallId: "tool", invocationId: "run", content: "Read.", isError: false };
    const prefix = { type: "thinking" as const, text: "Earlier. " };
    const combined = { ...prefix, text: "Earlier. Later." };
    const parts = [combined, call, output, { type: "text" as const, text: "Answer." }];
    act(() => {
      bridge.onChatThinking.mock.calls[0]![0]({ ...reply, delta: "Later." });
      bridge.onChatTool.mock.calls[0]![0]({ ...reply, part: call });
      bridge.onChatTool.mock.calls[0]![0]({ ...reply, part: output });
      bridge.onChatDelta.mock.calls[0]![0]({ ...reply, delta: "Answer." });
    });
    await act(async () => delayed.resolve([event.prompt, {
      ...event.assistant, parts: included ? structuredClone(parts.slice(0, included)) : [prefix],
    }]));
    expect(result.current.messages.at(-1)?.parts).toEqual(parts);
    act(() => bridge.onChatDone.mock.calls[0]![0]({ ...reply, completion }));
    expect(result.current.messages.at(-1)).toMatchObject({ parts, completion, streaming: false });
    expect(result.current.streaming).toBe(false);
  });

  it.each(["done", "delta-done", "error"])("打开已经运行的任务，历史返回前收到 %s 只补读一次并保留终态", async (kind) => {
    const delayed = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce([old, event.prompt, finished]);
    const { result } = observe();
    act(() => {
      if (kind === "delta-done") bridge.onChatDelta.mock.calls[0]![0]({ ...reply, delta: "reply." });
      if (kind === "error") bridge.onChatError.mock.calls[0]![0]({ ...reply, error: "failed" });
      else bridge.onChatDone.mock.calls[0]![0]({ ...reply, completion });
    });
    await act(async () => delayed.resolve([old, event.prompt, event.assistant]));
    expect(result.current.streaming).toBe(false);
    expect(result.current.messages).toHaveLength(3);
    expect(result.current.messages.at(-1)).toMatchObject(kind === "error"
      ? { streaming: false, streamFailed: true, parts: [{ text: "Full reply.\n\n⚠ failed" }] }
      : { ...finished, completion });
    expect(bridge.listMessages).toHaveBeenCalledTimes(2);
  });

  it.each(["done", "delta-done", "error"])("终态 %s 后补读失败仍保留已有历史和实时回复", async (kind) => {
    const delayed = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise).mockRejectedValueOnce(new Error("busy"));
    const { result } = observe();
    act(() => {
      if (kind === "delta-done") bridge.onChatDelta.mock.calls[0]![0]({ ...reply, delta: "Tail." });
      if (kind === "error") bridge.onChatError.mock.calls[0]![0]({ ...reply, error: "failed" });
      else bridge.onChatDone.mock.calls[0]![0]({ ...reply, completion });
    });
    await act(async () => delayed.resolve([old, event.prompt, event.assistant]));
    expect(result.current.historyRecovery).toBeUndefined();
    expect(result.current.streaming).toBe(false);
    expect(result.current.messages).toMatchObject([old, event.prompt, kind === "error"
      ? { streaming: false, streamFailed: true, parts: [{ text: "\n\n⚠ failed" }] }
      : { streaming: false, completion, parts: kind === "done" ? [] : [{ text: "Tail." }] }]);
    expect(bridge.listMessages).toHaveBeenCalledTimes(2);
  });

  it("工具事件和完成通知都先于历史回包，补读失败时保留思考及工具片段", async () => {
    const delayed = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise).mockRejectedValueOnce(new Error("busy"));
    const { result } = observe();
    const call = { type: "toolCall" as const, id: "read", invocationId: "turn", toolName: "Read", args: {} };
    act(() => {
      bridge.onChatThinking.mock.calls[0]![0]({ ...reply, delta: "Later." });
      bridge.onChatTool.mock.calls[0]![0]({ ...reply, part: call });
      bridge.onChatDone.mock.calls[0]![0]({ ...reply, completion });
    });
    await act(async () => delayed.resolve([event.prompt, { ...event.assistant, parts: [{ type: "thinking", text: "Earlier. " }] }]));
    expect(result.current.messages.at(-1)).toMatchObject({
      parts: [{ type: "thinking", text: "Earlier. Later." }, call], completion, streaming: false,
    });
  });

  it.each(["switch", "unmount"])("补读未完时 %s 会使旧请求失效", async (leave) => {
    const delayed = deferred<ChatMessage[]>();
    const refresh = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise).mockReturnValueOnce(refresh.promise).mockResolvedValueOnce([old]);
    const { result, rerender, unmount, off } = observe();
    act(() => bridge.onChatDone.mock.calls[0]![0]({ ...reply, completion }));
    await act(async () => delayed.resolve([event.prompt, event.assistant]));
    expect(bridge.listMessages).toHaveBeenCalledTimes(2);
    if (leave === "switch") {
      rerender({ id: "s2" });
      await waitFor(() => expect(result.current.messages).toEqual([old]));
    } else unmount();
    await act(async () => refresh.resolve([event.prompt, finished]));
    if (leave === "switch") expect(result.current.messages).toEqual([old]);
    else expect(off).toHaveBeenCalledOnce();
    expect(bridge.queryContextUsage).not.toHaveBeenCalledWith("s1");
  });

  it("宿主补读只返回空终态时不丢本地回复，完成与错误共用一次补读", async () => {
    const delayed = deferred<ChatMessage[]>();
    const refresh = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise).mockReturnValueOnce(refresh.promise);
    const { result } = observe();
    act(() => {
      bridge.onChatDelta.mock.calls[0]![0]({ ...reply, delta: "Reply." });
      bridge.onChatDone.mock.calls[0]![0]({ ...reply, completion });
    });
    await act(async () => delayed.resolve([event.prompt, event.assistant]));
    act(() => bridge.onChatError.mock.calls[0]![0]({ ...reply, error: "failed" }));
    await act(async () => refresh.resolve([event.prompt, { ...event.assistant, streaming: false }]));
    expect(result.current.messages.at(-1)).toMatchObject({
      parts: [{ text: "Reply.\n\n⚠ failed" }], completion, streaming: false, streamFailed: true,
    });
    expect(bridge.listMessages).toHaveBeenCalledTimes(2);
  });

  it("回读已含最新终答时不重复读取或拼接增量", async () => {
    const delayed = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise);
    const { result } = observe();
    act(() => {
      bridge.onChatDelta.mock.calls[0]![0]({ ...reply, delta: "reply." });
      bridge.onChatDone.mock.calls[0]![0]({ ...reply, completion });
    });
    await act(async () => delayed.resolve([event.prompt, finished]));
    expect(result.current.messages).toEqual([event.prompt, { ...finished, completion }]);
    expect(bridge.listMessages).toHaveBeenCalledOnce();
  });

  it("仅接收当前会话并沿用原增量、停止和完成路径，卸载时取消订阅", async () => {
    bridge.listMessages.mockResolvedValueOnce([old]);
    bridge.stopMessage.mockResolvedValueOnce(undefined);
    const { result, started, unmount, off } = observe();
    await waitFor(() => expect(result.current.messages).toEqual([old]));
    act(() => started({ ...event, sessionId: "elsewhere" }));
    expect(result.current.messages).toEqual([old]);
    act(() => started(event));
    expect(result.current.messages).toEqual([old, event.prompt, event.assistant]);
    expect(result.current.streaming).toBe(true);
    await act(async () => result.current.stop());
    expect(bridge.stopMessage).toHaveBeenCalledWith("s1", "auto-a");
    act(() => {
      bridge.onChatDelta.mock.calls[0]![0]({ sessionId: "s1", messageId: "auto-a", delta: "Done." });
      bridge.onChatDone.mock.calls[0]![0]({ sessionId: "s1", messageId: "auto-a" });
      started(event);
    });
    expect(result.current.streaming).toBe(false);
    expect(result.current.messages.at(-1)?.parts).toEqual([{ type: "text", text: "Done." }]);
    unmount();
    expect(off).toHaveBeenCalledOnce();
  });

  it.each([false, true])("迟到的历史不能覆盖执行期间的输入、增量和完成记录（历史含占位 %s）", async (hasPlaceholder) => {
    const delayed = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise);
    bridge.sendMessage.mockResolvedValueOnce({ messageId: "queued" });
    const { result, started } = observe();
    const completion = { finishReason: "stop", aborted: false };
    expect(result.current.historyLoading).toBe(true);
    act(() => {
      started(event);
      bridge.onChatDelta.mock.calls[0]![0]({ sessionId: "s1", messageId: "auto-a", delta: "Completed." });
      bridge.onChatDone.mock.calls[0]![0]({ sessionId: "s1", messageId: "auto-a", completion });
    });
    await act(async () => result.current.send("Next prompt."));
    await act(async () => delayed.resolve(hasPlaceholder ? [old, event.prompt, event.assistant] : [old]));
    expect(result.current.messages).toMatchObject([
      old, event.prompt, { id: "auto-a", streaming: false, parts: [{ type: "text", text: "Completed." }], completion },
      { role: "user", parts: [{ type: "text", text: "Next prompt." }] },
    ]);
    expect(result.current.streaming).toBe(true);
  });

  it("切换会话后丢弃前一会话正在等待回读的执行", async () => {
    const delayed = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce([old]);
    const { result, started, rerender } = observe();
    act(() => started(event));
    rerender({ id: "s2" });
    await waitFor(() => expect(result.current.historyLoading).toBe(false));
    await act(async () => delayed.resolve([event.prompt, event.assistant]));
    act(() => started(event));
    expect(result.current.messages).toEqual([old]);
    expect(result.current.streaming).toBe(false);
  });
});

describe("useChatStream 历史恢复", () => {
  const old: ChatMessage = { id: "original", role: "user", parts: [{ type: "text", text: "old" }], createdAt: 1 };
  const usage = (inputTokens: number): ChatContextUsageSnapshot => ({
    inputTokens,
    contextWindow: 1000,
    breakdown: { systemPrompt: 0, skills: 0, systemTools: 0, mcpTools: 0, messages: inputTokens, other: 0 },
    cache: { inputTokens, cachedInputTokens: 0 },
  });

  it("首次读取失败后仅在历史重试成功时读取计量，迟到的查询不能覆盖实时快照", async () => {
    bridge.listMessages.mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce([old]);
    const snapshot = deferred<ChatContextUsageSnapshot>();
    bridge.queryContextUsage.mockReturnValueOnce(snapshot.promise);
    const { result } = mount();
    await waitFor(() => expect(result.current.historyRecovery?.pending).toBe(false));
    expect(bridge.queryContextUsage).not.toHaveBeenCalled();
    await act(async () => result.current.historyRecovery!.retry());
    expect(bridge.queryContextUsage).toHaveBeenCalledExactlyOnceWith("s1");
    act(() => bridge.onChatContextUsage.mock.calls[0]![0]({ sessionId: "s1", snapshot: usage(50) }));
    await act(async () => snapshot.resolve(usage(10)));
    expect(result.current.contextUsage).toEqual(usage(50));
  });

  it("恢复会话后回填计量，离开再返回时丢弃旧查询，即使没有消息", async () => {
    const snapshot = deferred<ChatContextUsageSnapshot>();
    bridge.listMessages.mockRejectedValueOnce(new Error("busy"));
    bridge.queryContextUsage.mockReturnValueOnce(snapshot.promise).mockResolvedValueOnce(null).mockResolvedValueOnce(usage(55));
    const { result, rerender } = mount();
    await waitFor(() => expect(result.current.historyRecovery?.pending).toBe(false));
    await act(async () => result.current.historyRecovery!.retry());
    rerender({ id: "s2" });
    await waitFor(() => expect(result.current.historyLoading).toBe(false));
    rerender({ id: "s1" });
    await waitFor(() => expect(result.current.contextUsage).toEqual(usage(55)));
    await act(async () => snapshot.resolve(usage(11)));
    expect(result.current.contextUsage).toEqual(usage(55));
  });

  it("重试直接恢复计量，历史查询期间收到的实时快照优先", async () => {
    const slow = deferred<ChatMessage[]>();
    bridge.listMessages.mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce([]).mockReturnValueOnce(slow.promise);
    bridge.queryContextUsage.mockResolvedValueOnce(usage(20)).mockResolvedValueOnce(usage(5));
    const { result, rerender } = mount();
    await waitFor(() => expect(result.current.historyRecovery?.pending).toBe(false));
    expect(result.current.contextUsage).toBeNull();
    await act(async () => result.current.historyRecovery!.retry());
    expect(result.current.contextUsage).toEqual(usage(20));
    rerender({ id: "s2" });
    act(() => bridge.onChatContextUsage.mock.calls[0]![0]({ sessionId: "s2", snapshot: usage(88) }));
    await act(async () => slow.resolve([]));
    expect(result.current.contextUsage).toEqual(usage(88));
  });

  it("失败时拒绝发送和重发，单次重试后保留原有审批、附注和问题卡", async () => {
    const retry = deferred<ChatMessage[]>();
    const question = { requestId: "q", sessionId: "s1" };
    bridge.listPendingQuestions.mockResolvedValueOnce([question]);
    bridge.listMessages.mockRejectedValueOnce(new Error("unavailable")).mockReturnValueOnce(retry.promise);
    const { result, ensureSessionForSend } = mount();
    await waitFor(() => expect(result.current.historyRecovery?.pending).toBe(false));
    emitPermission(permission("p"));
    act(() => result.current.setPermissionNote("p", "note"));
    await act(async () => {
      await result.current.send("cannot send");
      await result.current.resend(old.id, "cannot edit");
    });
    const retryRead = result.current.historyRecovery!.retry;
    act(() => { retryRead(); retryRead(); });
    expect(result.current.historyRecovery?.pending).toBe(true);
    expect(result.current.permissionNotes).toEqual({ p: "note" });
    await act(async () => result.current.send("still blocked"));
    expect(ensureSessionForSend).not.toHaveBeenCalled();
    expect(bridge.sendMessage).not.toHaveBeenCalled();
    expect(bridge.resendMessage).not.toHaveBeenCalled();
    await act(async () => retry.resolve([old]));
    expect(result.current.historyRecovery).toBeUndefined();
    expect(result.current.messages).toEqual([old]);
    expect(result.current.permission?.requestId).toBe("p");
    expect(result.current.permissionNotes).toEqual({ p: "note" });
    expect(result.current.question).toEqual(question);
    act(retryRead);
    expect(bridge.listMessages).toHaveBeenCalledTimes(2);
    expect(bridge.listPendingQuestions).toHaveBeenCalledOnce();
  });

  it("重试仍失败后允许继续重试，空记录仅在确认成功后生效", async () => {
    bridge.listMessages.mockRejectedValueOnce(new Error()).mockRejectedValueOnce(new Error()).mockResolvedValueOnce([]);
    const { result } = mount();
    await waitFor(() => expect(result.current.historyRecovery?.pending).toBe(false));
    await act(async () => result.current.historyRecovery!.retry());
    expect(result.current.historyRecovery?.pending).toBe(false);
    await act(async () => result.current.historyRecovery!.retry());
    expect(result.current.historyRecovery).toBeUndefined();
    expect(result.current.historyLoading).toBe(false);
    expect(result.current.messages).toEqual([]);
  });

  it("离开再返回时丢弃上一轮重试的迟到结果", async () => {
    const retry = deferred<ChatMessage[]>();
    bridge.listMessages.mockRejectedValueOnce(new Error()).mockReturnValueOnce(retry.promise)
      .mockResolvedValueOnce([]).mockResolvedValueOnce([old]);
    const { result, rerender } = mount();
    await waitFor(() => expect(result.current.historyRecovery?.pending).toBe(false));
    act(() => result.current.historyRecovery!.retry());
    rerender({ id: "s2" });
    await waitFor(() => expect(result.current.historyLoading).toBe(false));
    rerender({ id: "s1" });
    await waitFor(() => expect(result.current.messages).toEqual([old]));
    await act(async () => retry.resolve([]));
    expect(result.current.messages).toEqual([old]);
    expect(result.current.historyRecovery).toBeUndefined();
  });

  it("重发与失败回读均被拒绝时保留已知历史和审批，允许再次读取", async () => {
    bridge.listMessages.mockResolvedValueOnce([old]).mockRejectedValueOnce(new Error()).mockResolvedValueOnce([old]);
    bridge.resendMessage.mockRejectedValueOnce(new Error());
    const { result } = mount();
    await waitFor(() => expect(result.current.messages).toEqual([old]));
    emitPermission(permission("in-flight"));
    await act(async () => result.current.resend(old.id, "changed"));
    expect(result.current.historyRevision).toBe(0);
    expect(result.current.messages).toEqual([old]);
    expect(result.current.streaming).toBe(false);
    expect(result.current.historyRecovery?.pending).toBe(false);
    expect(result.current.permission?.requestId).toBe("in-flight");
    await act(async () => result.current.historyRecovery!.retry());
    expect(result.current.historyRecovery).toBeUndefined();
    expect(result.current.permission?.requestId).toBe("in-flight");
  });
});

describe("useChatStream 分叉切口", () => {
  it("来源发送迟到失败不能解除目标会话的运行保护", async () => {
    const sending = deferred<void>();
    bridge.sendMessage.mockReturnValueOnce(sending.promise);
    bridge.listMessages.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: "busy", role: "assistant", parts: [], createdAt: 2, streaming: true },
    ]);
    const { result, rerender } = mount("source");
    await waitFor(() => expect(result.current.historyLoading).toBe(false));
    let pending: Promise<void>;
    await act(async () => { pending = result.current.send("source draft"); });
    rerender({ id: "child" });
    await waitFor(() => expect(result.current.streaming).toBe(true));
    await act(async () => {
      sending.reject(new Error("late"));
      await expect(pending).rejects.toThrow("late");
    });
    expect(result.current.streaming).toBe(true);
    expect(result.current.messages[0]?.id).toBe("busy");
  });

  it("切回会话时，先到的审批不能被较慢的历史查询清掉", async () => {
    const loaded = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(loaded.promise);
    bridge.chatPendingPermissions.mockResolvedValueOnce([permission("waiting")]);
    const { result } = mount();
    await act(async () => { await Promise.resolve(); });
    await act(async () => loaded.resolve([]));
    expect(result.current.permission?.requestId).toBe("waiting");
  });

  it("目标历史未返回时隐藏来源消息，即使两边的恢复编号相同", async () => {
    const source: ChatMessage = { id: "msg_restored_0", role: "user", parts: [{ type: "text", text: "source" }], createdAt: 1 };
    const target: ChatMessage = { ...source, parts: [{ type: "text", text: "target" }] };
    const loaded = deferred<ChatMessage[]>();
    bridge.listMessages.mockResolvedValueOnce([source]).mockReturnValueOnce(loaded.promise);
    const { result, rerender } = mount("source");
    await waitFor(() => expect(result.current.messages).toEqual([source]));
    rerender({ id: "target" });
    expect(result.current.messages).toEqual([]);
    expect(result.current.historyLoading).toBe(true);
    await act(async () => loaded.resolve([target]));
    expect(result.current.historyLoading).toBe(false);
    expect(result.current.messages).toEqual([target]);
  });
});

describe("useChatStream 权限请求", () => {
  it("同一请求响应中重复操作、落定后的旧选择均不再提交", async () => {
    const response = deferred<PermissionResult>();
    bridge.respondChatPermission.mockReturnValueOnce(response.promise);
    bridge.chatPendingPermissions.mockResolvedValue([permission("same")]);
    const { result } = mount();
    await waitFor(() => expect(result.current.permission).toBeTruthy());
    const submit = result.current.respondPermission;
    const first = submit("same", "allow");
    await submit("same", "deny");
    await act(async () => { response.resolve({ ok: true }); await first; });
    await submit("same", "allowSession");
    expect(bridge.respondChatPermission).toHaveBeenCalledOnce();
  });

  it("审批 IPC 失败保留拒绝原文并显式报告响应失败", async () => {
    bridge.respondChatPermission.mockRejectedValueOnce(new Error("private"));
    bridge.chatPendingPermissions.mockResolvedValue([permission("note")]);
    const { result } = mount();
    await waitFor(() => expect(result.current.permission).toBeTruthy());
    act(() => result.current.setPermissionNote("note", "keep"));
    await expect(result.current.respondPermission("note", "deny")).resolves.toEqual({ ok: false, reasonCode: "writeFailed" });
    expect(result.current.permissionNotes).toEqual({ note: "keep" });
  });

  it("切会话回来只恢复仍有效的同一请求，并保留它的附注和拒绝编辑状态", async () => {
    const first = permission("r1");
    const second = permission("r2");
    bridge.chatPendingPermissions.mockImplementation(async (sessionId: string) => {
      if (sessionId === "s2") return [];
      return [first];
    });
    const owner = ownerForTest();
    const { result, rerender } = mount("s1", owner);
    await waitFor(() => expect(result.current.pendingPermissions.map((request) => request.requestId)).toEqual(["r1"]));
    emitPermission(second);
    expect(result.current.pendingPermissions).toHaveLength(2);
    act(() => {
      result.current.setPermissionNote("r1", "第一份草稿");
      result.current.setPermissionNote("r2", "已失效的草稿");
      result.current.setPermissionDenialOpen("r1", true);
    });
    rerender({ id: "s2" });
    await waitFor(() => expect(result.current.pendingPermissions).toEqual([]));
    act(() => owner.settle("s1", "r2"));
    rerender({ id: "s1" });
    await waitFor(() => expect(result.current.pendingPermissions).toEqual([first]));
    expect(result.current.permissionNotes).toEqual({ r1: "第一份草稿" });
    expect(result.current.permissionDenialOpen).toEqual({ r1: true });
  });

  it("关闭转人工拒绝编辑器后保留附注，不再从旧快照恢复展开状态", async () => {
    const event = { ...permission("r1"), precheck: { decision: "ask", fallback: "undecided" } } as const;
    bridge.chatPendingPermissions.mockResolvedValue([event]);
    const { result } = mount();
    await waitFor(() => expect(result.current.pendingPermissions).toEqual([event]));
    act(() => result.current.setPermissionDenialOpen("r1", true));
    act(() => result.current.setPermissionNote("r1", "核对范围"));
    expect(result.current.permissionDenialOpen).toEqual({ r1: true });
    act(() => result.current.setPermissionDenialOpen("r1", false));
    expect(result.current.permissionDenialOpen).toEqual({});
    expect(result.current.permissionNotes).toEqual({ r1: "核对范围" });
    expect(result.current.pendingPermissions).toEqual([event]);
    expect(bridge.respondChatPermission).not.toHaveBeenCalled();
  });

  it("补卡在途时到达的新请求不被旧快照覆盖", async () => {
    const snapshot = deferred<ChatPermissionEvent[]>();
    bridge.chatPendingPermissions.mockReturnValue(snapshot.promise);
    const { result } = mount();
    await waitFor(() => expect(bridge.chatPendingPermissions).toHaveBeenCalledWith("s1"));
    emitPermission(permission("live-during-load"));
    await act(async () => snapshot.resolve([]));
    expect(result.current.pendingPermissions.map((request) => request.requestId)).toEqual(["live-during-load"]);
  });

  it("补卡在途时已落定的请求不会被迟到快照复活", async () => {
    const snapshot = deferred<ChatPermissionEvent[]>();
    bridge.chatPendingPermissions.mockReturnValue(snapshot.promise);
    const owner = ownerForTest();
    const { result } = mount("s1", owner);
    await waitFor(() => expect(bridge.chatPendingPermissions).toHaveBeenCalledWith("s1"));
    emitPermission(permission("settled-during-load"));
    act(() => owner.settle("s1", "settled-during-load"));
    await act(async () => snapshot.resolve([permission("settled-during-load")]));
    expect(result.current.pendingPermissions).toEqual([]);
    expect(result.current.permission).toBeNull();
  });

  it("有效请求为空时清除残留，不保留旧会话的待处理卡", async () => {
    bridge.chatPendingPermissions.mockResolvedValueOnce([permission("r1")]).mockResolvedValueOnce([]);
    const { result, rerender } = mount();
    await waitFor(() => expect(result.current.pendingPermissions).toHaveLength(1));
    rerender({ id: "s2" });
    await waitFor(() => expect(result.current.pendingPermissions).toEqual([]));
    expect(result.current.permission).toBeNull();
  });

  it("落定广播按会话和 requestId 清除，不误清另一个请求", async () => {
    bridge.chatPendingPermissions.mockResolvedValue([permission("r1"), permission("r2")]);
    const owner = ownerForTest();
    const { result } = mount("s1", owner);
    await waitFor(() => expect(result.current.pendingPermissions).toHaveLength(2));
    act(() => owner.settle("other", "r1"));
    expect(result.current.pendingPermissions).toHaveLength(2);
    act(() => owner.settle("s1", "r2"));
    expect(result.current.pendingPermissions.map((request) => request.requestId)).toEqual(["r1"]);
    expect(result.current.permission?.requestId).toBe("r1");
  });

  it("保存失败返回 ok:false 时保留请求与附注，重试成功才移除", async () => {
    const request = permission("r1");
    bridge.chatPendingPermissions.mockResolvedValue([request]);
    bridge.respondChatPermission
      .mockResolvedValueOnce({ ok: false, reasonCode: "writeFailed" } satisfies PermissionResult)
      .mockResolvedValueOnce({ ok: true } satisfies PermissionResult);
    const { result } = mount();
    await waitFor(() => expect(result.current.permission?.requestId).toBe("r1"));
    act(() => result.current.setPermissionNote("r1", "  原始附注\n第二行  "));
    const options = { note: "  原始附注\n第二行  ", save: { token: "preview-token" } };
    let failure: PermissionResult | void = undefined;
    await act(async () => { failure = await result.current.respondPermission("r1", "deny", options); });
    expect(failure).toEqual({ ok: false, reasonCode: "writeFailed" });
    expect(result.current.pendingPermissions.map((entry) => entry.requestId)).toEqual(["r1"]);
    expect(result.current.permissionNotes.r1).toBe(options.note);
    expect(bridge.respondChatPermission).toHaveBeenNthCalledWith(1, "r1", "deny", options);
    let success: PermissionResult | void = undefined;
    await act(async () => { success = await result.current.respondPermission("r1", "deny", options); });
    expect(success).toEqual({ ok: true });
    expect(result.current.pendingPermissions).toEqual([]);
    expect(result.current.permission).toBeNull();
    expect(result.current.permissionNotes).toEqual({});
  });

  it("应答抛错不吞掉待处理请求，旧式 void 成功仍可清除", async () => {
    bridge.chatPendingPermissions.mockResolvedValue([permission("r1"), permission("r2")]);
    bridge.respondChatPermission.mockRejectedValueOnce(new Error("ipc down")).mockResolvedValueOnce(undefined);
    const { result } = mount();
    await waitFor(() => expect(result.current.pendingPermissions).toHaveLength(2));
    await act(async () => { await result.current.respondPermission("r1", "allow"); });
    expect(result.current.pendingPermissions.map((request) => request.requestId)).toEqual(["r1", "r2"]);
    await act(async () => { await result.current.respondPermission("r1", "allow"); });
    expect(bridge.respondChatPermission).toHaveBeenNthCalledWith(1, "r1", "allow", undefined);
    expect(result.current.pendingPermissions.map((request) => request.requestId)).toEqual(["r2"]);
    expect(result.current.permission?.requestId).toBe("r2");
  });

  it("两个应答并发时各保留自己的请求，后返回的成功不清掉先返回的请求", async () => {
    bridge.chatPendingPermissions.mockResolvedValue([permission("r1"), permission("r2")]);
    const first = deferred<PermissionResult>();
    const second = deferred<PermissionResult>();
    bridge.respondChatPermission.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result } = mount();
    await waitFor(() => expect(result.current.pendingPermissions).toHaveLength(2));
    let firstResult!: Promise<PermissionResult | void>;
    let secondResult!: Promise<PermissionResult | void>;
    act(() => {
      firstResult = result.current.respondPermission("r1", "allow");
      secondResult = result.current.respondPermission("r2", "deny", { note: "第二个" });
    });
    await act(async () => {
      second.resolve({ ok: true });
      await secondResult;
    });
    expect(result.current.pendingPermissions.map((request) => request.requestId)).toEqual(["r1"]);
    await act(async () => {
      first.resolve({ ok: false, reasonCode: "expired" });
      await firstResult;
    });
    expect(result.current.pendingPermissions.map((request) => request.requestId)).toEqual(["r1"]);
  });

  it("共享 owner 时卸载不丢草稿，重新挂载只恢复活跃请求", async () => {
    const owner = new PermissionRequestLifecycle();
    bridge.chatPendingPermissions.mockResolvedValue([permission("r1")]);
    const first = renderHook(() => useChatStream({
      activeId: "s1",
      permissionLifecycle: owner,
      ensureSessionForSend: async () => "s1",
      onError: () => {},
    }));
    await waitFor(() => expect(first.result.current.pendingPermissions).toHaveLength(1));
    act(() => {
      first.result.current.setPermissionNote("r1", "卸载前草稿");
      first.result.current.setPermissionDenialOpen("r1", true);
    });
    first.unmount();
    expect(owner.snapshot("s1")).toEqual({
      permissionNotes: { r1: "卸载前草稿" },
      permissionDenialOpen: { r1: true },
    });

    bridge.chatPendingPermissions.mockResolvedValue([permission("r1")]);
    const second = renderHook(() => useChatStream({
      activeId: "s1",
      permissionLifecycle: owner,
      ensureSessionForSend: async () => "s1",
      onError: () => {},
    }));
    await waitFor(() => expect(second.result.current.pendingPermissions).toHaveLength(1));
    expect(second.result.current.permissionNotes).toEqual({ r1: "卸载前草稿" });
    expect(second.result.current.permissionDenialOpen).toEqual({ r1: true });
    second.unmount();
    owner.dispose();
    expect(owner.size).toBe(0);
  });

  it("away 结算删除共享 owner 草稿，返回时空恢复不复活旧请求", async () => {
    const owner = new PermissionRequestLifecycle();
    bridge.chatPendingPermissions.mockImplementation(async (sessionId: string) =>
      sessionId === "s1" ? [permission("r1")] : []);
    const rendered = renderHook(
      ({ id }) => useChatStream({
        activeId: id,
        permissionLifecycle: owner,
        ensureSessionForSend: async () => id,
        onError: () => {},
      }),
      { initialProps: { id: "s1" } },
    );
    await waitFor(() => expect(rendered.result.current.pendingPermissions).toHaveLength(1));
    act(() => rendered.result.current.setPermissionNote("r1", "away 草稿"));
    rendered.rerender({ id: "s2" });
    await waitFor(() => expect(rendered.result.current.pendingPermissions).toEqual([]));
    act(() => owner.settle("s1", "r1"));
    expect(owner.snapshot("s1")).toEqual({ permissionNotes: {}, permissionDenialOpen: {} });
    bridge.chatPendingPermissions.mockResolvedValue([permission("r1")]);
    rendered.rerender({ id: "s1" });
    await waitFor(() => expect(rendered.result.current.pendingPermissions).toEqual([]));
    expect(rendered.result.current.permissionNotes).toEqual({});
    rendered.unmount();
    owner.dispose();
  });

  it("并发可见会话的草稿与编辑焦点互不串用", async () => {
    const owner = new PermissionRequestLifecycle();
    bridge.chatPendingPermissions.mockImplementation(async (sessionId: string) => [permission("r1", sessionId)]);
    const main = renderHook(() => useChatStream({
      activeId: "s1",
      permissionLifecycle: owner,
      ensureSessionForSend: async () => "s1",
      onError: () => {},
    }));
    const aux = renderHook(() => useChatStream({
      activeId: "s2",
      permissionLifecycle: owner,
      ensureSessionForSend: async () => "s2",
      onError: () => {},
    }));
    await waitFor(() => {
      expect(main.result.current.pendingPermissions).toHaveLength(1);
      expect(aux.result.current.pendingPermissions).toHaveLength(1);
    });
    act(() => {
      main.result.current.setPermissionNote("r1", "主会话");
      aux.result.current.setPermissionNote("r1", "辅助会话");
      main.result.current.setPermissionDenialOpen("r1", true);
      aux.result.current.setPermissionDenialOpen("r1", true);
    });
    expect(main.result.current.permissionNotes).toEqual({ r1: "主会话" });
    expect(aux.result.current.permissionNotes).toEqual({ r1: "辅助会话" });
    expect(main.result.current.permissionDenialOpen).toEqual({ r1: true });
    expect(aux.result.current.permissionDenialOpen).toEqual({ r1: true });
    main.unmount();
    aux.unmount();
    owner.dispose();
  });

  it("旧桥缺少补卡与落定方法时仍可接收请求并两参数应答", async () => {
    delete (bridge as Partial<typeof bridge>).chatPendingPermissions;
    delete (bridge as Partial<typeof bridge>).onChatPermissionSettled;
    const { result } = mount();
    await waitFor(() => expect(bridge.listMessages).toHaveBeenCalledWith("s1"));
    emitPermission(permission("legacy"));
    expect(result.current.permission?.requestId).toBe("legacy");
    bridge.respondChatPermission.mockResolvedValue(undefined);
    await act(async () => { await result.current.respondPermission("legacy", "allowSession"); });
    expect(bridge.respondChatPermission).toHaveBeenCalledWith("legacy", "allowSession", undefined);
    expect(result.current.pendingPermissions).toEqual([]);
  });
});

describe("等待用户回答的原卡", () => {
  const old = { sessionId: "s1", requestId: "before", messageId: "prior" };
  const next = { sessionId: "s1", requestId: "new", messageId: "reply" };
  const send = (event: typeof old) => act(() => bridge.onChatQuestion.mock.calls[0]![0](event));
  const settle = (event: { sessionId?: string; requestId: string }) =>
    act(() => bridge.onChatQuestionSettled.mock.calls[0]![0](event));
  it.each([true, false])("父轮结束不能撤销异步子请求，结束时回读中 %s", async early => {
    const child = { ...old, origin: { kind: "subagent", childId: "live" } } as const;
    const approval = { ...permission("child"), origin: child.origin, messageId: old.messageId };
    const late = deferred<unknown[]>();
    const saved = deferred<ChatPermissionEvent[]>();
    bridge.listPendingQuestions.mockReturnValueOnce(late.promise);
    bridge.chatPendingPermissions.mockReturnValueOnce(saved.promise);
    const { result } = mount();
    const end = () => act(() => bridge.onChatDone.mock.calls[0]![0](old));
    if (early) end();
    await act(async () => { late.resolve([child]); saved.resolve([approval]); });
    if (!early) end();
    expect(result.current.permission).toEqual(approval);
    expect(result.current.question).toEqual(child);
    settle(child);
    expect(result.current.question).toBeNull();
  });

  it("接入活卡清单时，不根据完成事件推测来源不明的卡已撤下", async () => {
    window.innocencecode = { ...window.innocencecode, listPendingRequests: vi.fn() };
    bridge.listPendingQuestions.mockResolvedValueOnce([old]);
    const { result } = mount();
    await waitFor(() => expect(result.current.question).toEqual(old));
    act(() => bridge.onChatError.mock.calls[0]![0]({ ...old, error: "failed" }));
    expect(result.current.question).toEqual(old);
    settle(old);
    expect(result.current.question).toBeNull();
  });

  it("实时问题先到，慢回放不覆盖，跨会话同编号落定不误清", async () => {
    const late = deferred<unknown[]>();
    bridge.listPendingQuestions.mockReturnValueOnce(late.promise);
    const { result } = mount();
    send(next);
    await act(async () => late.resolve([old]));
    expect(result.current.question).toEqual(next);
    settle({ ...next, sessionId: "other" });
    expect(result.current.question).toEqual(next);
    settle({ requestId: next.requestId });
    expect(result.current.question).toBeNull();
  });

  it.each(["settled", "done", "error", "foreign"])("在途回放忽略撤回、已结束或不同会话的卡 %s", async reason => {
    const late = deferred<unknown[]>();
    bridge.listPendingQuestions.mockReturnValueOnce(late.promise);
    const { result } = mount();
    if (reason === "settled") settle(old);
    if (reason === "done") act(() => bridge.onChatDone.mock.calls[0]![0](old));
    if (reason === "error") act(() => bridge.onChatError.mock.calls[0]![0]({ ...old, error: "stopped" }));
    await act(async () => late.resolve([reason === "foreign" ? { ...old, sessionId: "other" } : old]));
    expect(result.current.question).toBeNull();
  });

  it("提问 IPC 失败不能当作成功，重试回执也不能清掉下一张卡", async () => {
    const late = deferred<void>();
    bridge.listPendingQuestions.mockResolvedValueOnce([old]);
    bridge.respondChatQuestion.mockRejectedValueOnce(new Error("private")).mockReturnValueOnce(late.promise);
    const { result } = mount();
    await waitFor(() => expect(result.current.question).toEqual(old));
    const respond = result.current.respondQuestion;
    await expect(respond(old.requestId, null)).rejects.toThrow();
    expect(result.current.question).toEqual(old);
    const pending = respond(old.requestId, null);
    settle(old);
    send(next);
    await act(async () => { late.resolve(); await pending; });
    expect(result.current.question).toEqual(next);
    await expect(respond(old.requestId, null)).rejects.toThrow();
    expect(bridge.respondChatQuestion).toHaveBeenCalledTimes(2);
  });
});

describe("useChatStream 发送路径", () => {
  it("空白文本无附件时不创建会话也不发送", async () => {
    const { result, ensureSessionForSend } = mount(null);
    await act(async () => { await result.current.send("  \n ", []); });
    expect(ensureSessionForSend).not.toHaveBeenCalled();
    expect(bridge.sendMessage).not.toHaveBeenCalled();
  });

  it("附件-only 轮保留空文本与附件，并把乐观气泡 id 传入主进程", async () => {
    bridge.sendMessage.mockResolvedValue({ messageId: "server-id" });
    const attachments: AttachmentPart[] = [{
      type: "attachment",
      name: "notes.md",
      source: { key: `sha256:${"a".repeat(64)}`, mediaType: "text/markdown", byteLength: 2 },
      representations: [{ kind: "text", content: { key: `sha256:${"c".repeat(64)}`, mediaType: "text/markdown", byteLength: 2 } }],
    }];
    const { result, ensureSessionForSend } = mount("s1");
    await act(async () => { await result.current.send("   ", attachments); });
    expect(ensureSessionForSend).toHaveBeenCalledOnce();
    expect(result.current.messages).toHaveLength(1);
    const optimistic = result.current.messages[0]!;
    expect(optimistic.parts).toEqual(attachments);
    expect(bridge.sendMessage).toHaveBeenCalledWith("s1", "", optimistic.id, attachments);
  });

  it("发送失败撤回乐观气泡并保留错误详情，供输入卡恢复草稿", async () => {
    bridge.sendMessage.mockRejectedValue(new Error("attachment rejected by host"));
    const { result, onError } = mount("s1");
    await act(async () => {
      await expect(result.current.send("保留这段", [])).rejects.toThrow("attachment rejected by host");
    });
    expect(result.current.messages).toEqual([]);
    expect(result.current.streaming).toBe(false);
    expect(onError).toHaveBeenCalledWith("sendMessage", "attachment rejected by host");
  });

  it("创建会话失败不发送并报告 createSession", async () => {
    const ensureSessionForSend = vi.fn(async () => { throw new Error("cannot create"); });
    const onError = vi.fn();
    const { result } = renderHook(() => useChatStream({ activeId: null, ensureSessionForSend, onError }));
    await act(async () => { await result.current.send("hello", []); });
    expect(bridge.sendMessage).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith("createSession");
  });

  it("扫描件拒绝时不截断历史，仅页图重发接收先于确认抵达的回复", async () => {
    const scan: AttachmentPart = {
      type: "attachment", name: "pages.pdf",
      source: { key: "sha256:" + "a".repeat(64), mediaType: "application/pdf", byteLength: 2048 },
      representations: [{ kind: "image", page: 2, content: {
        key: "sha256:" + "b".repeat(64), mediaType: "image/png", byteLength: 1024,
      } }],
    };
    const original: ChatMessage = { id: "u-old", role: "user", createdAt: 1, parts: [{ type: "text", text: "old" }, scan] };
    const answer: ChatMessage = { id: "m-old", role: "assistant", createdAt: 2, parts: [{ type: "text", text: "prior" }] };
    bridge.listMessages.mockResolvedValue([original, answer]);
    const reply = deferred<{ messageId: string }>();
    bridge.resendMessage.mockRejectedValueOnce(new Error("model-image-required")).mockReturnValueOnce(reply.promise);
    const { result } = mount();
    await waitFor(() => expect(result.current.messages).toEqual([original, answer]));
    await act(async () => { await expect(result.current.resend(original.id, "change")).rejects.toThrow("model-image-required"); });
    expect(result.current.messages).toEqual([original, answer]);
    expect(result.current.historyRevision).toBe(0);
    let resend!: Promise<void>;
    await act(async () => { resend = result.current.resend(original.id, ""); });
    expect(result.current.messages).toEqual([original, answer]);
    act(() => bridge.onChatDelta.mock.calls[0]![0]({ sessionId: "s1", messageId: "m-new", delta: "first" }));
    await act(async () => { reply.resolve({ messageId: "m-new" }); await resend; });
    expect(result.current.messages).toMatchObject([
      { role: "user", parts: [scan] },
      { role: "assistant", id: "m-new", parts: [{ type: "text", text: "first" }] },
    ]);
    expect(bridge.resendMessage).toHaveBeenLastCalledWith("s1", original.id, "", result.current.messages[0]!.id);
    expect(result.current.historyRevision).toBe(1);
  });

  it("编辑重发保留附件并使用新的乐观用户消息 id", async () => {
    const original: ChatMessage = {
      id: "u-old",
      role: "user",
      createdAt: 1,
      parts: [
        { type: "text", text: "旧问题" },
        {
          type: "attachment",
          name: "a.txt",
          source: { key: `sha256:${"b".repeat(64)}`, mediaType: "text/plain", byteLength: 1 },
          representations: [{ kind: "text", content: { key: `sha256:${"d".repeat(64)}`, mediaType: "text/plain", byteLength: 1 } }],
        },
      ],
    };
    bridge.listMessages.mockResolvedValue([original]);
    bridge.resendMessage.mockResolvedValue({ messageId: "m-new" });
    const { result } = mount();
    await waitFor(() => expect(result.current.messages).toEqual([original]));
    await act(async () => { await result.current.resend("u-old", "新问题"); });
    expect(result.current.historyRevision).toBe(1);
    const replacement = result.current.messages[0]!;
    expect(replacement.id).not.toBe("u-old");
    expect(replacement.parts[0]).toEqual({ type: "text", text: "新问题" });
    expect(replacement.parts[1]).toEqual(original.parts[1]);
    expect(bridge.resendMessage).toHaveBeenCalledWith("s1", "u-old", "新问题", replacement.id);
  });
});


describe("未投递输入退回恢复清单", () => {
  const reading: ChatMessage = { role: "assistant", id: "reading", parts: [{ type: "text", text: "Active" }], createdAt: 1, streaming: true };
  const prompt: ChatMessage = { role: "user", id: "queued", parts: [{ type: "text", text: "Later" }], createdAt: 2 };
  const placeholder: ChatMessage = { role: "assistant", id: "waiting", parts: [], createdAt: 3, streaming: true };
  const returned = { sessionId: "s1", promptId: "queued", messageId: "waiting", streaming: true };

  function connected() {
    const off = vi.fn();
    const subscribe = vi.fn<InnocenceCodeApi["onChatInputReturned"]>(() => off);
    window.innocencecode = { ...window.innocencecode, onChatInputReturned: subscribe };
    const app = mount();
    const emit = (payload = returned) => act(() => subscribe.mock.calls[0]![0](payload));
    return { ...app, emit, off };
  }

  it("保留其他回合和它的审批附注，忽略跨会话及重复通知，卸载移除监听", async () => {
    bridge.listMessages.mockResolvedValueOnce([reading, prompt, placeholder]);
    const { result, emit, unmount, off } = connected();
    await waitFor(() => expect(result.current.messages).toHaveLength(3));
    emitPermission(permission("current"));
    act(() => result.current.setPermissionNote("current", "retain"));
    emit({ ...returned, sessionId: "other" });
    expect(result.current.messages).toHaveLength(3);
    emit();
    emit({ ...returned, streaming: false });
    expect(result.current.messages).toEqual([reading]);
    expect(result.current.streaming).toBe(true);
    expect(result.current.permissionNotes.current).toBe("retain");
    unmount();
    expect(off).toHaveBeenCalledOnce();
  });

  it("历史载入期间收到退回通知，旧回包和占位不会复活", async () => {
    const delayed = deferred<ChatMessage[]>();
    bridge.listMessages.mockReturnValueOnce(delayed.promise);
    const { result, emit } = connected();
    emit({ ...returned, streaming: false });
    await act(async () => delayed.resolve([prompt, placeholder]));
    expect(result.current.messages).toEqual([]);
    expect(result.current.streaming).toBe(false);
  });

  it("主机在确认接收前拒绝另一条消息，只退该条，不关闭当前回复与审批", async () => {
    bridge.listMessages.mockResolvedValueOnce([reading]);
    const { result } = connected();
    await waitFor(() => expect(result.current.messages).toEqual([reading]));
    emitPermission(permission("current"));
    bridge.sendMessage.mockRejectedValueOnce(new Error("storage unavailable"));
    await act(async () => { await expect(result.current.send("Second")).rejects.toThrow(); });
    expect(result.current.messages).toEqual([reading]);
    expect(result.current.streaming).toBe(true);
    expect(result.current.permission?.requestId).toBe("current");
  });

  it("仅有本地乐观气泡时收到退回，后续消息不因旧回执而丢失", async () => {
    const { result, emit } = connected();
    await waitFor(() => expect(result.current.historyLoading).toBe(false));
    bridge.sendMessage.mockResolvedValue({ messageId: "waiting" });
    await act(async () => result.current.send("One"));
    const promptId = result.current.messages[0]!.id;
    await act(async () => result.current.send("Two"));
    emit({ ...returned, promptId, streaming: false });
    expect(result.current.streaming).toBe(true);
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0]?.parts).toEqual([{ type: "text", text: "Two" }]);
    emit({ ...returned, promptId: result.current.messages[0]!.id, streaming: false });
    expect(result.current.messages).toEqual([]);
    expect(result.current.streaming).toBe(false);
  });
});


it.each([true, false])("连续两笔都拒收，不把上一条乐观发送保留为活动回复，顺序拒绝 %s", async (ordered) => {
  const first = deferred<{ messageId: string }>();
  const next = deferred<{ messageId: string }>();
  bridge.sendMessage.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise);
  const { result } = mount();
  await waitFor(() => expect(result.current.historyLoading).toBe(false));
  let start!: Promise<void>, end!: Promise<void>;
  await act(async () => { start = result.current.send("one"); });
  await act(async () => { end = result.current.send("two"); });
  expect(result.current.messages).toHaveLength(2);
  await act(async () => {
    (ordered ? first : next).reject(new Error("refused"));
    await expect(ordered ? start : end).rejects.toThrow("refused");
  });
  expect(result.current.streaming).toBe(true);
  expect(result.current.messages).toHaveLength(1);
  await act(async () => {
    (ordered ? next : first).reject(new Error("refused"));
    await expect(ordered ? end : start).rejects.toThrow("refused");
  });
  expect(result.current.streaming).toBe(false);
  expect(result.current.messages).toEqual([]);
});


it.each(["Pending input unavailable", "Session unavailable", "Workspace unavailable", "Session storage unavailable"])(
  "接收失败 %s 走现有本地化通知，不展示桥接诊断", async (reason) => {
    bridge.sendMessage.mockRejectedValueOnce(new Error("Error invoking remote method 'chat:send': Error: " + reason));
    const { result, onError } = mount();
    await waitFor(() => expect(result.current.historyLoading).toBe(false));
    await act(async () => { await expect(result.current.send("draft")).rejects.toThrow(reason); });
    expect(onError).toHaveBeenCalledWith("sendMessage", undefined);
    expect(result.current.streaming).toBe(false);
  },
);


it("切走再回同一会话，旧发送迟到拒绝不影响新审批、询问和附注", async () => {
  const sending = deferred<{ messageId: string }>();
  bridge.sendMessage.mockReturnValueOnce(sending.promise);
  bridge.chatPendingPermissions.mockImplementation(async (id) => id === "s1" ? [permission("live")] : []);
  const { result, rerender, onError } = mount("s1");
  await waitFor(() => expect(result.current.permission?.requestId).toBe("live"));
  act(() => result.current.setPermissionNote("live", "keep"));
  let pending!: Promise<void>;
  await act(async () => { pending = result.current.send("old input"); });
  rerender({ id: "other" });
  await waitFor(() => expect(result.current.historyLoading).toBe(false));
  const reading = deferred<ChatMessage[]>();
  bridge.listMessages.mockReturnValueOnce(reading.promise);
  rerender({ id: "s1" });
  await act(async () => { await Promise.resolve(); });
  act(() => {
    bridge.onChatQuestion.mock.calls[0]![0]({ sessionId: "s1", requestId: "new-question" });
  });
  await act(async () => {
    sending.reject(new Error("late failure"));
    await expect(pending).rejects.toThrow("late failure");
  });
  await act(async () => reading.resolve([]));
  expect(result.current.permission?.requestId).toBe("live");
  expect(result.current.permissionNotes.live).toBe("keep");
  expect(result.current.question?.requestId).toBe("new-question");
  expect(onError).not.toHaveBeenCalled();
});
