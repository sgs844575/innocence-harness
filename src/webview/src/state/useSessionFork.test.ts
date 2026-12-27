// @vitest-environment jsdom
// G-06a WP4：只按用户消息创建文本分叉；迟到结果不抢当前会话、草稿或焦点。
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, InnocenceCodeApi, Session } from "../../../shared/ipc";
import { useSessionFork } from "./useSessionFork";

const forkSession = vi.fn();

function installBridge(): void {
  window.innocencecode = { forkSession } as unknown as InnocenceCodeApi;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function message(id: string, role: ChatMessage["role"]): ChatMessage {
  return { id, role, parts: [{ type: "text", text: id }], createdAt: 1 };
}

function child(id = "session-fork"): Session {
  return {
    id,
    title: "A · 分叉",
    workspaceRoot: "D:/Projects/alpha",
    createdAt: 2,
    updatedAt: 2,
    messageCount: 1,
    forkedFrom: { sessionId: "session-a", messageId: "u1" },
    aux: false,
  } as Session;
}

function mount(activeId: string | null = "session-a", messages: ChatMessage[] = [message("u1", "user")], streaming = false, isChatView = true) {
  const selectSession = vi.fn();
  const rendered = renderHook(
    (props: { activeId: string | null; messages: ChatMessage[]; streaming: boolean; isChatView: boolean }) =>
      useSessionFork({
        activeId: props.activeId,
        isChatView: props.isChatView,
        messages: props.messages,
        streaming: props.streaming,
        selectSession,
      }),
    { initialProps: { activeId, messages, streaming, isChatView } },
  );
  return { ...rendered, selectSession };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  installBridge();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as { innocencecode?: unknown }).innocencecode;
});

describe("useSessionFork G-06a", () => {
  it("仅在活动聊天页调用现有分叉入口，只发送用户消息切口", async () => {
    const request = deferred<Session | null>();
    forkSession.mockReturnValue(request.promise);
    const { result, selectSession } = mount();
    const initialRequest = result.current.request;

    act(() => result.current.request("u1"));
    expect(result.current.pending).toBe(true);
    expect(result.current.inProgress).toBe(true);
    expect(result.current.request).toBe(initialRequest);
    expect(forkSession).toHaveBeenCalledExactlyOnceWith("session-a", { upToMessageId: "u1" });
    expect(selectSession).not.toHaveBeenCalled();

    await act(async () => request.resolve(child()));
    expect(selectSession).toHaveBeenCalledExactlyOnceWith("session-fork");
    expect(result.current.pending).toBe(false);
    expect(result.current.inProgress).toBe(false);
    expect(result.current.notice?.key).toBe("chat.fork.created");
  });

  it("延迟成功且仍在来源聊天页时使用返回的新会话 ID 导航", async () => {
    const request = deferred<Session | null>();
    forkSession.mockReturnValue(request.promise);
    const { result, selectSession } = mount();
    act(() => result.current.request("u1"));
    await act(async () => request.resolve(child("returned-child")));

    expect(selectSession).toHaveBeenCalledExactlyOnceWith("returned-child");
    expect(result.current.notice?.key).toBe("chat.fork.created");
  });

  it("延迟成功但已切换会话时保留当前视图与焦点，只报告创建于他处", async () => {
    const request = deferred<Session | null>();
    forkSession.mockReturnValue(request.promise);
    const { result, rerender, selectSession } = mount();
    act(() => result.current.request("u1"));

    rerender({ activeId: "session-b", messages: [message("u2", "user")], streaming: false, isChatView: true });
    expect(result.current.pending).toBe(true);
    expect(result.current.inProgress).toBe(false);
    const editor = document.createElement("textarea");
    document.body.append(editor);
    editor.value = "正在编辑其他会话";
    editor.focus();
    editor.setSelectionRange(2, 5);

    await act(async () => request.resolve(child()));
    expect(selectSession).not.toHaveBeenCalled();
    expect(result.current.notice?.key).toBe("chat.fork.createdElsewhere");
    expect(document.activeElement).toBe(editor);
    expect(editor.value).toBe("正在编辑其他会话");
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 5]);
    editor.remove();
  });

  it("延迟失败留在来源会话并提示，不导航、不抢焦点", async () => {
    const request = deferred<Session | null>();
    forkSession.mockReturnValue(request.promise);
    const { result, selectSession } = mount();
    const editor = document.createElement("textarea");
    document.body.append(editor);
    editor.focus();
    act(() => result.current.request("u1"));

    await act(async () => request.reject(new Error("fork unavailable")));
    expect(selectSession).not.toHaveBeenCalled();
    expect(result.current.pending).toBe(false);
    expect(result.current.inProgress).toBe(false);
    expect(result.current.notice?.key).toBe("chat.fork.failed");
    expect(document.activeElement).toBe(editor);
    editor.remove();
  });

  it("桥接同步抛错也会解除忙碌，允许用户重试", async () => {
    forkSession.mockImplementationOnce(() => { throw new Error("bridge unavailable"); });
    const { result, selectSession } = mount();
    await act(async () => result.current.request("u1"));
    expect(result.current.notice?.key).toBe("chat.fork.failed");
    expect(result.current.pending).toBe(false);
    forkSession.mockResolvedValueOnce(child());
    await act(async () => result.current.request("u1"));
    expect(selectSession).toHaveBeenCalledExactlyOnceWith("session-fork");
  });

  it("旧菜单回调不能用重复编号在目标会话创建分叉", () => {
    const { result, rerender } = mount();
    forkSession.mockResolvedValueOnce(null);
    const staleRequest = result.current.request;
    rerender({ activeId: "session-b", messages: [message("u1", "user")], streaming: false, isChatView: true });
    act(() => staleRequest("u1"));
    expect(forkSession).not.toHaveBeenCalled();
  });

  it("空结果视为失败并提示，不导航", async () => {
    forkSession.mockResolvedValue(null);
    const { result, selectSession } = mount();
    await act(async () => result.current.request("u1"));

    expect(selectSession).not.toHaveBeenCalled();
    expect(result.current.pending).toBe(false);
    expect(result.current.notice?.key).toBe("chat.fork.failed");
  });

  it("进行中、无会话、助手消息和未知切口都不调用分叉入口", () => {
    const { result, rerender } = mount("session-a", [message("u1", "user"), message("a1", "assistant")], true, true);
    act(() => result.current.request("u1"));
    expect(result.current.notice?.key).toBe("chat.fork.running");
    expect(forkSession).not.toHaveBeenCalled();

    rerender({ activeId: null, messages: [message("u1", "user")], streaming: false, isChatView: true });
    act(() => result.current.request("u1"));
    expect(forkSession).not.toHaveBeenCalled();
    expect(result.current.notice?.key).toBe("chat.fork.failed");

    for (const id of ["a1", "missing", ""]) {
      rerender({ activeId: "session-a", messages: [message("u1", "user"), message("a1", "assistant")], streaming: false, isChatView: true });
      act(() => result.current.request(id));
    }
    expect(forkSession).not.toHaveBeenCalled();
  });

  it("重复点击只创建一个分叉，不发送工作树选项", async () => {
    const request = deferred<Session | null>();
    forkSession.mockReturnValue(request.promise);
    const { result } = mount();
    act(() => {
      result.current.request("u1");
      result.current.request("u1");
      result.current.request("u1");
    });
    expect(forkSession).toHaveBeenCalledExactlyOnceWith("session-a", { upToMessageId: "u1" });

    await act(async () => request.resolve(child()));
    expect(forkSession).toHaveBeenCalledOnce();
    expect(forkSession.mock.calls[0]?.[1]).not.toHaveProperty("worktree");
  });

  it("切换到非聊天视图后迟到成功只报告创建于他处，不导航", async () => {
    const request = deferred<Session | null>();
    forkSession.mockReturnValue(request.promise);
    const { result, rerender, selectSession } = mount();
    act(() => result.current.request("u1"));

    rerender({ activeId: "session-a", messages: [message("u1", "user")], streaming: false, isChatView: false });
    await act(async () => request.resolve(child()));
    expect(selectSession).not.toHaveBeenCalled();
    expect(result.current.notice?.key).toBe("chat.fork.createdElsewhere");
  });

  it("无桥时不请求、不抛出，提示未能创建分叉", async () => {
    delete (window as { innocencecode?: unknown }).innocencecode;
    const { result, selectSession } = mount();
    await act(async () => result.current.request("u1"));

    expect(forkSession).not.toHaveBeenCalled();
    expect(selectSession).not.toHaveBeenCalled();
    expect(result.current.notice?.key).toBe("chat.fork.failed");
    expect(result.current.pending).toBe(false);
  });

  it("进行中切换非聊天视图后隐藏进度，但仍保持全局 pending", async () => {
    const request = deferred<Session | null>();
    forkSession.mockReturnValue(request.promise);
    const { result, rerender } = mount();
    act(() => result.current.request("u1"));
    expect(result.current.inProgress).toBe(true);

    rerender({ activeId: "session-a", messages: [message("u1", "user")], streaming: false, isChatView: false });
    expect(result.current.pending).toBe(true);
    expect(result.current.inProgress).toBe(false);
    await act(async () => request.resolve(child()));
  });

  it("切换离开后再返回来源会话，迟到成功只报告创建于他处", async () => {
    const request = deferred<Session | null>();
    forkSession.mockReturnValue(request.promise);
    const { result, rerender, selectSession } = mount();
    act(() => result.current.request("u1"));
    rerender({ activeId: "session-b", messages: [message("u2", "user")], streaming: false, isChatView: true });
    rerender({ activeId: "session-a", messages: [message("u1", "user")], streaming: false, isChatView: true });
    expect(result.current.pending).toBe(true);

    await act(async () => request.resolve(child()));
    expect(selectSession).not.toHaveBeenCalled();
    expect(result.current.notice?.key).toBe("chat.fork.createdElsewhere");
  });

  it("卸载后忽略迟到成功、失败和结果提示", async () => {
    const success = deferred<Session | null>();
    const failure = deferred<Session | null>();
    forkSession.mockReturnValueOnce(success.promise).mockReturnValueOnce(failure.promise);
    const first = mount();
    act(() => first.result.current.request("u1"));
    first.unmount();
    await act(async () => success.resolve(child()));
    expect(first.selectSession).not.toHaveBeenCalled();

    const second = mount();
    act(() => second.result.current.request("u1"));
    second.unmount();
    await act(async () => failure.reject(new Error("late failure")));
    expect(second.selectSession).not.toHaveBeenCalled();
  });

  it("提示在四秒后消失，新提示替换旧提示并重置计时", async () => {
    forkSession.mockResolvedValue(null);
    const { result } = mount();
    await act(async () => result.current.request("u1"));
    const firstId = result.current.notice?.id;
    expect(firstId).toEqual(expect.any(Number));

    act(() => vi.advanceTimersByTime(3000));
    expect(result.current.notice?.id).toBe(firstId);
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current.notice).toBeNull();

    await act(async () => result.current.request("u1"));
    const secondId = result.current.notice?.id;
    expect(secondId).not.toBe(firstId);
    act(() => vi.advanceTimersByTime(3000));
    forkSession.mockResolvedValueOnce(null);
    await act(async () => result.current.request("u1"));
    const thirdId = result.current.notice?.id;
    expect(thirdId).not.toBe(secondId);
    act(() => vi.advanceTimersByTime(3000));
    expect(result.current.notice?.id).toBe(thirdId);
    act(() => vi.advanceTimersByTime(1000));
    expect(result.current.notice).toBeNull();
  });

  it("无效结果对象视为失败，不猜测新会话 ID", async () => {
    forkSession.mockResolvedValue({ id: "", title: "invalid" });
    const { result, selectSession } = mount();
    await act(async () => result.current.request("u1"));
    expect(selectSession).not.toHaveBeenCalled();
    expect(result.current.notice?.key).toBe("chat.fork.failed");
    expect(result.current.pending).toBe(false);
  });
});
