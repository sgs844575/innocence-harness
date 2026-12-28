// @vitest-environment jsdom
// 会话估算：打开/装载后读取，完成和切回时刷新，旧会话响应不得回写。
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, HarnessSettings, SessionCostEstimate, TurnCostEstimate } from "../../../shared/ipc";
import { useAppSessionCost } from "./useAppSessionCost";
import { useSessionCost } from "./useSessionCost";

const getSessionCost = vi.fn();

function installBridge(): void {
  window.innocencecode = { getSessionCost } as unknown as Window["innocencecode"];
}

function estimate(amount: number): SessionCostEstimate {
  return { turns: [], pricedTurns: 1, totalTurns: 1, amount };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  installBridge();
  getSessionCost.mockResolvedValue(estimate(0.00225));
});

afterEach(() => {
  cleanup();
  delete (window as { innocencecode?: unknown }).innocencecode;
});

describe("useSessionCost", () => {
  it("打开会话读取估算，消息装载后按会话与轮边界刷新", async () => {
    const { result, rerender } = renderHook(
      ({ sessionId, refreshKey }: { sessionId: string; refreshKey: string }) =>
        useSessionCost({ sessionId, refreshKey }),
      { initialProps: { sessionId: "session-a", refreshKey: "load:a:2:false" } },
    );
    await waitFor(() => expect(result.current.cost?.amount).toBe(0.00225));
    expect(getSessionCost).toHaveBeenCalledWith("session-a");

    rerender({ sessionId: "session-a", refreshKey: "load:a:2:false" });
    expect(getSessionCost).toHaveBeenCalledOnce();

    rerender({ sessionId: "session-a", refreshKey: "done:a:3:false" });
    await waitFor(() => expect(getSessionCost).toHaveBeenCalledTimes(2));
  });

  it("切换到新会话时立即清除旧合计，旧请求迟到不覆盖新会话", async () => {
    const oldRequest = deferred<SessionCostEstimate>();
    getSessionCost.mockImplementation((sessionId: string) =>
      sessionId === "session-a" ? oldRequest.promise : Promise.resolve(estimate(0.01)),
    );
    const { result, rerender } = renderHook(
      ({ sessionId, refreshKey }: { sessionId: string; refreshKey: string }) =>
        useSessionCost({ sessionId, refreshKey }),
      { initialProps: { sessionId: "session-a", refreshKey: "load:a:2:false" } },
    );
    await waitFor(() => expect(getSessionCost).toHaveBeenCalledWith("session-a"));

    rerender({ sessionId: "session-b", refreshKey: "load:b:1:false" });
    expect(result.current.cost).toBeUndefined();
    await waitFor(() => expect(result.current.cost?.amount).toBe(0.01));

    await act(async () => oldRequest.resolve(estimate(99)));
    expect(result.current.cost?.amount).toBe(0.01);
  });

  it("同一会话的旧响应不覆盖较新的完成或设置回读结果", async () => {
    const first = deferred<SessionCostEstimate>();
    getSessionCost.mockReturnValueOnce(first.promise).mockResolvedValueOnce(estimate(0.02));
    const { result, rerender } = renderHook(
      ({ sessionId, refreshKey }: { sessionId: string; refreshKey: string }) =>
        useSessionCost({ sessionId, refreshKey }),
      { initialProps: { sessionId: "session-a", refreshKey: "load:a:2:false" } },
    );
    await waitFor(() => expect(getSessionCost).toHaveBeenCalledOnce());

    rerender({ sessionId: "session-a", refreshKey: "done:a:2:false" });
    await waitFor(() => expect(result.current.cost?.amount).toBe(0.02));
    await act(async () => first.resolve(estimate(99)));
    expect(result.current.cost?.amount).toBe(0.02);
  });

  it("读取失败保留当前会话已有估算，落地态清除估算", async () => {
    getSessionCost.mockRejectedValueOnce(new Error("unavailable"));
    const { result, rerender } = renderHook(
      ({ sessionId, refreshKey }: { sessionId: string | null; refreshKey: string }) =>
        useSessionCost({ sessionId, refreshKey }),
      { initialProps: { sessionId: "session-a" as string | null, refreshKey: "load:a:2:false" } },
    );
    await waitFor(() => expect(getSessionCost).toHaveBeenCalledOnce());
    expect(result.current.cost).toBeUndefined();

    rerender({ sessionId: "session-a", refreshKey: "done:a:2:false" });
    await waitFor(() => expect(result.current.cost?.amount).toBe(0.00225));
    rerender({ sessionId: null, refreshKey: "done:a:2:false" });
    expect(result.current.cost).toBeUndefined();
    expect(getSessionCost).toHaveBeenCalledTimes(2);
  });

  it("首次打开只读取一次，返回聊天再读取一次，设置页内不重复请求", async () => {
    const { result, rerender } = renderHook(
      ({ sessionId, settingsViewOpen, messages }: { sessionId: string; settingsViewOpen: boolean; messages: ChatMessage[] }) =>
        useAppSessionCost({
          sessionId,
          settingsViewOpen,
          messages,
          settings: null as HarnessSettings | null,
          patch: vi.fn(async () => {}),
        }),
      { initialProps: { sessionId: "session-a", settingsViewOpen: false, messages: [] as ChatMessage[] } },
    );
    await waitFor(() => expect(result.current.cost?.amount).toBe(0.00225));
    expect(getSessionCost).toHaveBeenCalledOnce();

    rerender({ sessionId: "session-a", settingsViewOpen: true, messages: [] });
    expect(getSessionCost).toHaveBeenCalledOnce();
    rerender({ sessionId: "session-a", settingsViewOpen: false, messages: [] });
    await waitFor(() => expect(getSessionCost).toHaveBeenCalledTimes(2));
    rerender({ sessionId: "session-a", settingsViewOpen: false, messages: [{ id: "u1", role: "user", parts: [], createdAt: 1 }] });
    await waitFor(() => expect(getSessionCost).toHaveBeenCalledTimes(3));
    rerender({ sessionId: "session-a", settingsViewOpen: false, messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "delta" }], createdAt: 1 }] });
    expect(getSessionCost).toHaveBeenCalledTimes(3);
  });

  it("无 completion 的复制历史不算轮边界，设置页装载与返回聊天各读取一次", async () => {
    const copied = { id: "copied", role: "assistant", parts: [], createdAt: 1, streaming: false } as ChatMessage;
    const { result, rerender } = renderHook(
      ({ sessionId, settingsViewOpen, messages }: { sessionId: string; settingsViewOpen: boolean; messages: ChatMessage[] }) =>
        useAppSessionCost({
          sessionId,
          settingsViewOpen,
          messages,
          settings: null,
          patch: vi.fn(async () => {}),
        }),
      { initialProps: { sessionId: "session-a", settingsViewOpen: false, messages: [] as ChatMessage[] } },
    );
    await waitFor(() => expect(result.current.cost?.amount).toBe(0.00225));
    expect(getSessionCost).toHaveBeenCalledOnce();

    rerender({ sessionId: "session-a", settingsViewOpen: true, messages: [copied] });
    // 复制历史本身不是完成轮；设置页装载只应触发一次消息边界读取。
    await waitFor(() => expect(getSessionCost).toHaveBeenCalledTimes(2));
    rerender({ sessionId: "session-a", settingsViewOpen: false, messages: [copied] });
    await waitFor(() => expect(getSessionCost).toHaveBeenCalledTimes(3));
  });

  it("配置弹窗更改单价后重新计价，失败时向表单返回错误并保留旧值", async () => {
    const patch = vi.fn(async () => {}).mockRejectedValueOnce(new Error("save failed"));
    const { result } = renderHook(() => useAppSessionCost({
      sessionId: "session-a", settingsViewOpen: true, messages: [], settings: null, patch,
    }));
    await waitFor(() => expect(result.current.cost?.amount).toBe(0.00225));
    const edit = { op: "edit" as const, profileId: "provider-a", modelId: "model-a", changes: { priceInput: 0 } };
    await expect(result.current.saveModelConfiguration(edit)).rejects.toThrow("save failed");
    expect(getSessionCost).toHaveBeenCalledOnce();
    await act(() => result.current.saveModelConfiguration(edit));
    expect(patch).toHaveBeenLastCalledWith({ modelConfiguration: edit });
    expect(getSessionCost).toHaveBeenCalledTimes(2);
  });

  it("保存 A 的迟到回执不刷新或覆盖已切换到的 B", async () => {
    let resolveSave!: () => void;
    const patch = vi.fn(() => new Promise<void>((resolve) => { resolveSave = resolve; }));
    const { result, rerender } = renderHook(
      ({ sessionId }: { sessionId: string }) =>
        useAppSessionCost({
          sessionId,
          settingsViewOpen: false,
          messages: [],
          settings: null,
          patch,
        }),
      { initialProps: { sessionId: "session-a" } },
    );
    await waitFor(() => expect(getSessionCost).toHaveBeenCalledWith("session-a"));
    const saving = result.current.saveModelRates!("provider-a", "model-a", { priceInput: 4 });
    rerender({ sessionId: "session-b" });
    await waitFor(() => expect(getSessionCost).toHaveBeenCalledWith("session-b"));
    const callsBefore = getSessionCost.mock.calls.length;

    await act(async () => resolveSave());
    await saving;
    expect(getSessionCost).toHaveBeenCalledTimes(callsBefore);
    expect(result.current.cost?.amount).toBe(0.00225);
  });

  it("轮级编辑只接受仍存在且有 completion 的当前会话消息", () => {
    const completed = { id: "a1", role: "assistant", parts: [], createdAt: 1, completion: { finishReason: "stop", aborted: false } } as ChatMessage;
    const copied = { id: "copied", role: "assistant", parts: [], createdAt: 1 } as ChatMessage;
    const model = { id: "model-a", name: "Model A", source: "manual" as const };
    const { result } = renderHook(() => useAppSessionCost({
      sessionId: "session-a",
      settingsViewOpen: false,
      messages: [completed, copied],
      settings: { profiles: [{ id: "provider-a", models: [model] }] },
      patch: vi.fn(async () => {}),
    }));
    const turn: TurnCostEstimate = {
      messageId: "a1", providerId: "provider-a", modelId: "model-a", status: "priced", editable: true,
    };
    act(() => result.current.editCost?.(turn));
    expect(result.current.ratesTarget?.model).toBe(model);
    act(() => result.current.editCost?.({ ...turn, messageId: "copied" }));
    expect(result.current.ratesTarget?.model).toBe(model);
    act(() => result.current.editCost?.({ ...turn, providerId: "missing" }));
    expect(result.current.ratesTarget?.model).toBe(model);
    act(() => result.current.closeRates());
    expect(result.current.ratesTarget).toBeNull();
  });

  it("会话切换后迟到的旧刷新回调不会重新请求旧会话", async () => {
    const oldRequest = deferred<SessionCostEstimate>();
    getSessionCost.mockImplementation((sessionId: string) =>
      sessionId === "session-a" ? oldRequest.promise : Promise.resolve(estimate(0.01)),
    );
    const { result, rerender } = renderHook(
      ({ sessionId, refreshKey }: { sessionId: string; refreshKey: string }) => useSessionCost({ sessionId, refreshKey }),
      { initialProps: { sessionId: "session-a", refreshKey: "load:a:2:false" } },
    );
    await waitFor(() => expect(getSessionCost).toHaveBeenCalledWith("session-a"));
    const staleRefresh = result.current.refresh;
    rerender({ sessionId: "session-b", refreshKey: "load:b:1:false" });
    await waitFor(() => expect(result.current.cost?.amount).toBe(0.01));

    act(() => staleRefresh(true));
    expect(getSessionCost.mock.calls.map(([sessionId]) => sessionId)).toEqual(["session-a", "session-b"]);
    await act(async () => oldRequest.resolve(estimate(99)));
    expect(result.current.cost?.amount).toBe(0.01);
  });

  it("无预加载桥时不请求、不抛出，保持无估算", () => {
    delete (window as { innocencecode?: unknown }).innocencecode;
    const { result } = renderHook(() => useSessionCost({ sessionId: "session-a", refreshKey: "load:a:2:false" }));
    expect(getSessionCost).not.toHaveBeenCalled();
    expect(result.current.cost).toBeUndefined();
  });

  it("旧桥缺少 getSessionCost 时不请求、不抛出", () => {
    window.innocencecode = {} as Window["innocencecode"];
    const { result } = renderHook(() => useSessionCost({ sessionId: "session-a", refreshKey: "load:a:2:false" }));
    expect(getSessionCost).not.toHaveBeenCalled();
    expect(result.current.cost).toBeUndefined();
  });

  it("手动刷新强制读取新估算，旧在途响应不能覆盖新结果", async () => {
    const first = deferred<SessionCostEstimate>();
    const second = deferred<SessionCostEstimate>();
    getSessionCost.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { result } = renderHook(() => useSessionCost({ sessionId: "session-a", refreshKey: "load:a:2:false" }));
    await waitFor(() => expect(getSessionCost).toHaveBeenCalledOnce());

    act(() => result.current.refresh(true));
    expect(getSessionCost).toHaveBeenCalledTimes(2);
    await act(async () => second.resolve(estimate(0.0045)));
    await waitFor(() => expect(result.current.cost?.amount).toBe(0.0045));
    await act(async () => first.resolve(estimate(99)));
    expect(result.current.cost?.amount).toBe(0.0045);
  });
});
