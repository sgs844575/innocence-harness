// @vitest-environment jsdom
import { StrictMode, type ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { BudgetApi, BudgetChange, BudgetResult, BudgetTarget } from "../../../../../shared/budgetIpc";
import { BudgetProvider, useBudget, useBudgetAvailable, useBudgetNotice } from "./BudgetProvider";

const first = { kind: "session", id: "first" } as const;
const second = { kind: "session", id: "second" } as const;
const automation = { kind: "automation", id: "first" } as const;
const source = { ...automation, started: true, sessionId: first.id };

function sample() {
  const listeners = new Set<(message: BudgetChange) => void>();
  const getBudget = vi.fn<BudgetApi["getBudget"]>(async target => ({
    ok: true, budget: {
      target, amount: "3", revision: 5, since: 10, warned: true, policy: { warnAt: 1, stopAt: 4 },
      priced: 3, unknown: 0, pending: 0, acknowledged: 0,
    },
  }));
  const off = vi.fn((callback: (message: BudgetChange) => void) => listeners.delete(callback));
  const client: BudgetApi = {
    getBudget, updateBudget: vi.fn(),
    onBudgetChanged: vi.fn(fn => { listeners.add(fn); return () => { off(fn); }; }),
  };
  function wrapper({ children }: { children: ReactNode }) {
    return <BudgetProvider client={client}>{children}</BudgetProvider>;
  }
  const emit = (message: BudgetChange) => act(async () => { listeners.forEach(on => on(message)); });
  return { wrapper, client, getBudget, off, emit, listeners };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([true, false])("缺少注入客户端时不读取全局对象，带有挂载容器=%s", async mounted => {
  const app = sample();
  vi.stubGlobal("innocencecode", app.client);
  function wrapper({ children }: { children: ReactNode }) {
    return mounted ? <BudgetProvider>{children}</BudgetProvider> : <>{children}</>;
  }
  const { result } = renderHook(() => ({
    available: useBudgetAvailable(), binding: useBudget(first), notice: useBudgetNotice(first),
  }), { wrapper });
  expect(result.current.available).toBe(false);
  expect(result.current.binding.phase).toBe("unavailable");
  expect(result.current.notice).toBeUndefined();
  await expect(result.current.binding.update({ expectedRevision: 0, policy: { warnAt: 1, stopAt: 2 } }))
    .resolves.toEqual({ ok: false, reason: "disabled" });
  expect(app.getBudget).not.toHaveBeenCalled();
  expect(app.client.onBudgetChanged).not.toHaveBeenCalled();
});

it("同一窗口只建立一份订阅，无目标和通知订阅均不引发明细读取", async () => {
  const app = sample();
  const { result, rerender, unmount } = renderHook(({ open }: { open: boolean }) => ({
    available: useBudgetAvailable(),
    notice: useBudgetNotice(automation),
    empty: useBudgetNotice(),
    amount: useBudget(open ? { ...first } : undefined),
    peer: useBudget(open ? first : undefined),
  }), { wrapper: app.wrapper, initialProps: { open: false } });
  expect(result.current.available).toBe(true);
  expect(result.current.amount.phase).toBe("unavailable");
  await app.emit({ target: first, source, reason: "price", event: "blocked" });
  expect(result.current.notice).toMatchObject({ target: first, source });
  expect(result.current.empty).toBeUndefined();
  expect(app.getBudget).not.toHaveBeenCalled();
  await act(async () => rerender({ open: true }));
  rerender({ open: true });
  expect(app.getBudget).toHaveBeenCalledExactlyOnceWith(first);
  expect(result.current.amount).toBe(result.current.peer);
  expect(result.current.amount.notice?.reason).toBe("price");
  await app.emit({ target: second, event: "changed" });
  expect(app.getBudget).toHaveBeenCalledOnce();
  await app.emit({ target: first, event: "changed" });
  expect(result.current.notice).toBeUndefined();
  expect(app.getBudget).toHaveBeenCalledTimes(2);
  expect(app.client.onBudgetChanged).toHaveBeenCalledOnce();
  unmount();
  expect(app.off).toHaveBeenCalledOnce();
  expect(app.listeners.size).toBe(0);
});

it("切换时先隐藏金额和提醒，旧读取到达不能覆盖新对象", async () => {
  const app = sample();
  let finish!: (reply: BudgetResult) => void;
  const { result, rerender } = renderHook((target: BudgetTarget) => useBudget(target),
    { wrapper: app.wrapper, initialProps: first as BudgetTarget });
  await app.emit({ target: first, event: "warning" });
  expect(result.current.notice?.event).toBe("warning");
  app.getBudget.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  act(() => result.current.refresh());
  expect(result.current).toMatchObject({ phase: "loading", budget: { target: first, amount: "3" } });
  rerender(second);
  expect(result.current.phase).toBe("loading");
  expect(result.current.budget).toBeUndefined();
  expect(result.current.notice).toBeUndefined();
  await act(async () => finish({ ok: false, reason: "missing" }));
  expect(result.current).toMatchObject({ phase: "ready", budget: { target: second } });
});

it("替换客户端后释放旧订阅，过期回调和旧绑定不能劫持相同目标", async () => {
  const a = sample();
  const b = sample();
  let client = a.client;
  function wrapper({ children }: { children: ReactNode }) {
    return <BudgetProvider client={client}>{children}</BudgetProvider>;
  }
  const { result, rerender } = renderHook(() => useBudget(first), { wrapper });
  await appReady();
  const old = result.current;
  const [late] = a.listeners;
  client = b.client;
  await act(async () => rerender());
  expect(a.off).toHaveBeenCalledOnce();
  await act(async () => { late({ event: "blocked", target: first, reason: "storage" }); old.refresh(); });
  expect(result.current.notice).toBeUndefined();
  expect(a.getBudget).toHaveBeenCalledOnce();
  expect(b.getBudget).toHaveBeenCalledOnce();
});

it("反复挂载清理仍只有一份有效监听，释放次数与订阅相同", async () => {
  const app = sample();
  function wrapper({ children }: { children: ReactNode }) {
    return <StrictMode><BudgetProvider client={app.client}>{children}</BudgetProvider></StrictMode>;
  }
  const { result, unmount } = renderHook(() => useBudget(first), { wrapper });
  await appReady();
  expect(app.listeners.size).toBe(1);
  expect(result.current.phase).toBe("ready");
  await app.emit({ event: "warning", target: first });
  expect(result.current.notice).toMatchObject({ event: "warning" });
  unmount();
  expect(app.off).toHaveBeenCalledTimes(vi.mocked(app.client.onBudgetChanged).mock.calls.length);
  expect(app.listeners.size).toBe(0);
});

it("旧的关闭操作不能清除刚刚到达的新拦截", async () => {
  const app = sample();
  const { result } = renderHook(() => useBudget(automation), { wrapper: app.wrapper });
  await app.emit({ event: "blocked", source, target: first, reason: "limit" });
  const oldDismiss = result.current.dismiss;
  await app.emit({ event: "blocked", source, target: first, reason: "unknown" });
  act(() => oldDismiss());
  expect(result.current.notice?.reason).toBe("unknown");
  act(() => result.current.dismiss());
  expect(result.current.notice).toBeUndefined();
});

async function appReady() {
  await act(async () => { await Promise.resolve(); });
}

it("补齐当前单价后清除既有缺价和转发，保留真实的停止金额拦截与提醒", async () => {
  const app = sample();
  let pricesReady = false;
  const { result, rerender } = renderHook(() => ({
    own: useBudget(first).notice,
    peer: useBudgetNotice(automation),
    other: useBudgetNotice(second),
  }), { wrapper: ({ children }: { children: ReactNode }) =>
    <BudgetProvider client={app.client} pricesReady={pricesReady}>{children}</BudgetProvider> });
  await app.emit({ target: first, event: "warning" });
  await app.emit({ target: first, event: "blocked", reason: "price", source });
  await app.emit({ target: second, event: "blocked", reason: "limit" });
  rerender();
  expect(result.current.own?.reason).toBe("price");
  expect(result.current.peer?.reason).toBe("price");
  pricesReady = true;
  rerender();
  expect(result.current.own?.event).toBe("warning");
  expect(result.current.peer).toBeUndefined();
  expect(result.current.other?.reason).toBe("limit");
  expect(app.client.updateBudget).not.toHaveBeenCalled();
  expect(app.client.onBudgetChanged).toHaveBeenCalledOnce();
});
