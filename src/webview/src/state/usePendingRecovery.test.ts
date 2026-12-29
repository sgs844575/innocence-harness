// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PendingInputView, PendingRecoveryCommand, PendingRecoveryList, PendingRecoveryResult,
} from "../../../shared/pendingRecoveryIpc";
import { usePendingRecovery } from "./usePendingRecovery";

const list = vi.fn<(id: string) => Promise<PendingRecoveryList>>();
const command = vi.fn<(request: PendingRecoveryCommand) => Promise<PendingRecoveryResult>>();
const subscribe = vi.fn<(listener: (id: string) => void) => () => void>();
const sendMessage = vi.fn();
const listeners = new Set<(id: string) => void>();
const changed = (id: string) => listeners.forEach((listener) => listener(id));
const sent = { ok: true, action: "sent" } as const;
const discarded = { ok: true, action: "discarded" } as const;
const base = { sessionId: "a" as string | undefined, streaming: false, modelKey: "one/model:image" };

function entry(changes: Partial<PendingInputView> = {}): PendingInputView {
  return {
    id: "first", version: "version-1", sessionId: "a", source: "main", workspaceRoot: "private/root",
    kind: "steer", text: "private message", createdAt: 42,
    attachments: [{ name: "private.txt", byteLength: 8 }], ...changes,
  };
}

function rows(...items: PendingInputView[]): PendingRecoveryList {
  return { ok: true, items };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

function mount(initialProps = base) {
  return renderHook(({ sessionId, streaming, modelKey }) => usePendingRecovery(sessionId, streaming, modelKey), { initialProps });
}

const settle = () => act(async () => { await Promise.resolve(); });

beforeEach(() => {
  list.mockReset().mockResolvedValue(rows(entry()));
  command.mockReset().mockResolvedValue(sent);
  subscribe.mockReset().mockImplementation((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  });
  window.innocencecode = {
    pendingRecoveryList: list, pendingRecoveryCommand: command, onPendingRecoveryChanged: subscribe, sendMessage,
  } as unknown as Window["innocencecode"];
});

afterEach(() => {
  cleanup();
  listeners.clear();
  delete (window as { innocencecode?: unknown }).innocencecode;
});

describe("原会话待处理清单", () => {
  it.each(["offline", "old", "none"] as const)("无可用桥或会话时不占位、不请求 %s", async (mode) => {
    if (mode === "offline") delete (window as { innocencecode?: unknown }).innocencecode;
    if (mode === "old") window.innocencecode = {} as Window["innocencecode"];
    const { result } = mount(mode === "none" ? { ...base, sessionId: undefined } : base);
    act(() => result.current.refresh());
    expect(result.current).toMatchObject({ items: [], unavailable: false, loading: false, busyId: null });
    expect(await result.current.run(entry(), "send")).toBeUndefined();
    expect(subscribe).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  });

  it("只展示本会话并保留宿主顺序，切服务、附件能力、流态及对应通知均重查，不自动发送", async () => {
    const second = entry({ id: "second", kind: "queue", createdAt: 1 });
    list.mockResolvedValue(rows(entry(), entry({ sessionId: "b", text: "other" }), second));
    const { result, rerender, unmount } = mount();
    await settle();
    expect(result.current.items.map((item) => item.id)).toEqual(["first", "second"]);
    expect(list).toHaveBeenCalledExactlyOnceWith("a");
    act(() => changed("b"));
    rerender({ ...base });
    expect(list).toHaveBeenCalledOnce();
    act(() => changed("a"));
    await settle();
    expect(list).toHaveBeenCalledTimes(2);
    const model = { ...base, modelKey: "two/model:image" };
    rerender(model);
    await settle();
    list.mockResolvedValueOnce(rows(entry({ reason: "unsupported" })));
    const textOnly = { ...model, modelKey: "two/model:text" };
    rerender(textOnly);
    await settle();
    expect(result.current.items[0].reason).toBe("unsupported");
    rerender({ ...textOnly, streaming: true });
    await settle();
    expect(result.current.items[0].reason).toBe("active");
    expect(await result.current.run(result.current.items[0], "send")).toBeUndefined();
    rerender(textOnly);
    await settle();
    expect(list).toHaveBeenCalledTimes(6);
    expect(command).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
    expect(listeners.size).toBe(1);
    unmount();
    expect(listeners.size).toBe(0);
    act(() => changed("a"));
    expect(list).toHaveBeenCalledTimes(6);
  });

  it("同会话迟到的成功和失败不能覆盖最近读取，重读期间禁止旧确认", async () => {
    const { result } = mount();
    await settle();
    const initial = result.current.items[0];
    const earlier = deferred<PendingRecoveryList>();
    const stale = deferred<PendingRecoveryList>();
    const latest = deferred<PendingRecoveryList>();
    list.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(stale.promise).mockReturnValueOnce(latest.promise);
    act(() => { result.current.refresh(); changed("a"); result.current.refresh(); });
    expect(result.current.loading).toBe(true);
    expect(await result.current.run(initial, "discard")).toBeUndefined();
    const version = entry({ version: "latest" });
    await act(async () => latest.resolve(rows(version)));
    await act(async () => earlier.resolve(rows(entry({ version: "late" }))));
    await act(async () => stale.resolve({ ok: false, reason: "unavailable" }));
    expect(result.current).toMatchObject({ items: [version], loading: false, unavailable: false });
    expect(await result.current.run(initial, "send")).toBeUndefined();
    expect(await result.current.run(entry({ id: "unknown" }), "discard")).toBeUndefined();
    expect(await result.current.run(entry({ sessionId: "b", version: "latest" }), "send")).toBeUndefined();
    expect(command).not.toHaveBeenCalled();
  });

  it("离开再返回创建新查询，旧侦听、刷新、操作和回执彻底失效", async () => {
    const old = deferred<PendingRecoveryList>();
    list.mockReturnValueOnce(old.promise).mockResolvedValueOnce(rows(entry({ sessionId: "b" }))).mockResolvedValueOnce(rows(entry()));
    const { result, rerender } = mount();
    const stale = result.current;
    const oldListener = [...listeners][0]!;
    const previous = [...listeners];
    rerender({ ...base, sessionId: "b" });
    expect(result.current.items).toEqual([]);
    await settle();
    expect(result.current.items[0].sessionId).toBe("b");
    expect(listeners.has(previous[0])).toBe(false);
    rerender(base);
    expect(result.current.items).toEqual([]);
    await settle();
    act(() => { stale.refresh(); oldListener("a"); });
    expect(await stale.run(entry(), "discard")).toBeUndefined();
    await act(async () => old.resolve(rows(entry({ text: "obsolete" }))));
    expect(result.current.items).toEqual([entry()]);
    expect(list.mock.calls.map(([id]) => id)).toEqual(["a", "b", "a"]);
    expect(command).not.toHaveBeenCalled();
  });

  it("读失败保留原内容与独立重试，不把旧列表作为可用操作依据", async () => {
    list.mockRejectedValueOnce(new Error("private storage detail")).mockResolvedValueOnce(rows(entry()))
      .mockResolvedValueOnce({ ok: false, reason: "unavailable" }).mockResolvedValueOnce(rows());
    const { result } = mount();
    await settle();
    expect(result.current).toMatchObject({ unavailable: true, items: [], loading: false });
    await act(async () => result.current.refresh());
    expect(result.current).toMatchObject({ unavailable: false, items: [entry()] });
    await act(async () => result.current.refresh());
    expect(result.current).toMatchObject({ unavailable: true, items: [entry()], loading: false });
    expect(await result.current.run(entry(), "discard")).toBeUndefined();
    await act(async () => result.current.refresh());
    expect(result.current).toMatchObject({ unavailable: false, items: [], loading: false });
    expect(command).not.toHaveBeenCalled();
  });

  it.each(["listen", "remove"] as const)("可选通知桥 %s 失效时直接读取和卸载仍然安全", async (phase) => {
    subscribe.mockImplementation(() => {
      if (phase === "listen") throw new Error("listener unavailable");
      return () => { throw new Error("already disconnected"); };
    });
    const { result, unmount } = mount();
    await settle();
    expect(result.current.items).toEqual([entry()]);
    unmount();
    act(() => result.current.refresh());
    expect(list).toHaveBeenCalledOnce();
  });

  it("同名模型跨服务切换时旧授权结果晚到也不能解锁附件发送", async () => {
    const old = deferred<PendingRecoveryList>();
    list.mockReturnValueOnce(old.promise).mockResolvedValueOnce(rows(entry({ reason: "unsupported" })));
    const { result, rerender } = mount();
    rerender({ ...base, modelKey: "other/model:text" });
    await settle();
    await act(async () => old.resolve(rows(entry())));
    expect(result.current.items[0].reason).toBe("unsupported");
    expect(await result.current.run(entry(), "send")).toBeUndefined();
    expect(command).not.toHaveBeenCalled();
  });
});

describe("单条恢复操作", () => {
  it.each(["send", "discard"] as const)("只提交 %s 所需的四项引用，回执之前阻止重复与不同项并发", async (action) => {
    const next = entry({ id: "second" });
    list.mockResolvedValue(rows(entry(), next));
    const operation = deferred<PendingRecoveryResult>();
    command.mockReturnValueOnce(operation.promise);
    const { result } = mount();
    await settle();
    const state = result.current;
    const item = state.items[0];
    let pending!: Promise<PendingRecoveryResult | undefined>;
    act(() => { pending = state.run(item, action); });
    expect(command).toHaveBeenCalledExactlyOnceWith({ action, id: "first", sessionId: "a", version: "version-1" });
    expect(result.current.busyId).toBe("first");
    expect(await state.run(item, action)).toBeUndefined();
    expect(await state.run(next, "discard")).toBeUndefined();
    expect(command).toHaveBeenCalledOnce();
    const success = action === "send" ? sent : discarded;
    await act(async () => { operation.resolve(success); expect(await pending).toEqual(success); });
    expect(result.current.busyId).toBeNull();
    expect(result.current.items).toEqual([next]);
    expect(await state.run(item, action)).toBeUndefined();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("命令在途时合并状态更新，保留处理中的项目并在回执后重查，不让旧列表复活已处理版本", async () => {
    const operation = deferred<PendingRecoveryResult>();
    command.mockReturnValueOnce(operation.promise);
    const { result, rerender } = mount();
    await settle();
    let pending!: Promise<PendingRecoveryResult | undefined>;
    act(() => { pending = result.current.run(result.current.items[0], "send"); });
    act(() => { changed("a"); result.current.refresh(); changed("a"); });
    rerender({ ...base, streaming: true, modelKey: "new/same" });
    expect(result.current.busyId).toBe("first");
    expect(result.current.items[0].id).toBe("first");
    expect(list).toHaveBeenCalledOnce();
    list.mockResolvedValue(rows(entry(), entry({ id: "new" })));
    await act(async () => { operation.resolve(sent); expect(await pending).toEqual(sent); });
    expect(list).toHaveBeenCalledTimes(2);
    expect(result.current.items.map((item) => item.id)).toEqual(["new"]);
    expect(result.current.busyId).toBeNull();
    expect(command).toHaveBeenCalledOnce();
  });

  it.each(["switch", "unmount"] as const)("操作期间 %s，迟到结果不修改新状态也不返回给旧窗口", async (phase) => {
    const operation = deferred<PendingRecoveryResult>();
    command.mockReturnValueOnce(operation.promise);
    const { result, rerender, unmount } = mount();
    await settle();
    let pending!: Promise<PendingRecoveryResult | undefined>;
    act(() => { pending = result.current.run(result.current.items[0], "discard"); });
    if (phase === "switch") {
      rerender({ ...base, sessionId: "b" });
      expect(result.current.busyId).toBeNull();
      expect(result.current.items).toEqual([]);
      rerender(base);
      await settle();
    } else unmount();
    const reads = list.mock.calls.length;
    await act(async () => { operation.resolve(discarded); expect(await pending).toBeUndefined(); });
    if (phase === "switch") expect(result.current.items).toEqual([entry()]);
    expect(list).toHaveBeenCalledTimes(reads);
  });

  it("失效响应保留核查内容直至重读，新版本不能被旧确认提交", async () => {
    const fresh = deferred<PendingRecoveryList>();
    list.mockResolvedValueOnce(rows(entry())).mockReturnValueOnce(fresh.promise);
    command.mockResolvedValueOnce({ ok: false, reason: "stale" });
    const { result } = mount();
    await settle();
    const selected = result.current.items[0];
    await act(async () => {
      expect(await result.current.run(selected, "discard")).toEqual({ ok: false, reason: "stale" });
    });
    expect(result.current).toMatchObject({ loading: true, items: [entry()], busyId: null });
    await act(async () => fresh.resolve(rows(entry({ version: "v2", reason: "expired" }))));
    expect(await result.current.run(selected, "discard")).toBeUndefined();
    expect(result.current.items[0].version).toBe("v2");
    expect(command).toHaveBeenCalledOnce();
  });

  it("遇到已过期回执先更新原条目，旧窗口中的丢弃确认不能误用新版本", async () => {
    const fresh = deferred<PendingRecoveryList>();
    list.mockResolvedValueOnce(rows(entry())).mockReturnValueOnce(fresh.promise);
    command.mockResolvedValueOnce({ ok: false, reason: "expired" });
    const { result } = mount();
    await settle();
    const old = result.current.items[0];
    await act(async () => {
      expect(await result.current.run(old, "send")).toEqual({ ok: false, reason: "expired" });
    });
    expect(result.current).toMatchObject({ items: [{ ...old, reason: "expired" }], loading: true });
    await act(async () => fresh.resolve(rows(entry({ version: "other", reason: "expired" }))));
    expect(await result.current.run(old, "discard")).toBeUndefined();
    expect(command).toHaveBeenCalledOnce();
  });

  it("预检拒绝即更新原因，失去结果不再次发送，核查项仍可显式移除", async () => {
    const fresh = deferred<PendingRecoveryList>();
    list.mockResolvedValueOnce(rows(entry())).mockReturnValueOnce(fresh.promise);
    command.mockRejectedValueOnce(new Error("private endpoint")).mockResolvedValueOnce(discarded);
    const { result } = mount();
    await settle();
    await act(async () => {
      expect(await result.current.run(result.current.items[0], "send")).toEqual({ ok: false, reason: "uncertain" });
    });
    expect(result.current.items[0].reason).toBe("uncertain");
    await act(async () => fresh.resolve(rows(entry())));
    expect(result.current.items[0].reason).toBe("uncertain");
    expect(await result.current.run(entry(), "send")).toBeUndefined();
    expect(command).toHaveBeenCalledOnce();
    await act(async () => {
      expect(await result.current.run(result.current.items[0], "discard")).toEqual(discarded);
    });
    expect(result.current.items).toEqual([]);
  });

  it("失败重读发生故障时保留最近现场，恢复读取后才允许手动再试", async () => {
    const fresh = deferred<PendingRecoveryList>();
    list.mockResolvedValueOnce(rows(entry())).mockReturnValueOnce(fresh.promise);
    command.mockResolvedValueOnce({ ok: false, reason: "failed" });
    const { result } = mount();
    await settle();
    await act(async () => {
      expect(await result.current.run(result.current.items[0], "send")).toEqual({ ok: false, reason: "failed" });
    });
    await act(async () => fresh.resolve({ ok: false, reason: "unavailable" }));
    expect(result.current).toMatchObject({ items: [entry()], unavailable: true });
    expect(await result.current.run(entry(), "send")).toBeUndefined();
    await act(async () => result.current.refresh());
    expect(command).toHaveBeenCalledOnce();
    await act(async () => { expect(await result.current.run(result.current.items[0], "send")).toEqual(sent); });
    expect(command).toHaveBeenCalledTimes(2);
  });

  it("移除失败且无法重查时，原先待核查的消息仍保留原标记", async () => {
    const unknown = entry({ reason: "uncertain" });
    list.mockResolvedValueOnce(rows(unknown)).mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    command.mockResolvedValueOnce({ ok: false, reason: "unavailable" });
    const { result } = mount();
    await settle();
    await act(async () => {
      expect(await result.current.run(unknown, "discard")).toEqual({ ok: false, reason: "unavailable" });
    });
    expect(result.current).toMatchObject({ unavailable: true, items: [unknown] });
    expect(await result.current.run(unknown, "send")).toBeUndefined();
    expect(command).toHaveBeenCalledOnce();
  });

  it("禁止仅凭修改后的视图发送受限来源和附件，附件独立输入仍可发送", async () => {
    const blocked = [
      entry({ id: "task", source: "task" }), entry({ id: "background", source: "background" }),
      entry({ id: "unsupported", reason: "unsupported" }), entry({ id: "missing", reason: "missing" }),
      entry({ id: "expired", reason: "expired" }), entry({ id: "unknown", reason: "uncertain" }),
    ];
    const attachmentOnly = entry({ text: "" });
    list.mockResolvedValue(rows(...blocked, attachmentOnly));
    const { result } = mount();
    await settle();
    for (const item of blocked) {
      expect(await result.current.run({ ...item, source: "main", reason: undefined }, "send")).toBeUndefined();
    }
    expect(command).not.toHaveBeenCalled();
    await act(async () => { expect(await result.current.run(attachmentOnly, "send")).toEqual(sent); });
    expect(command).toHaveBeenCalledExactlyOnceWith({ action: "send", sessionId: "a", id: "first", version: "version-1" });
  });
});
