// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PendingRequestItem, PendingRequestLocation } from "../../../../shared/pendingRequestsIpc";
import { usePendingNavigation, type PendingNavigationInput } from "./usePendingNavigation";
import { attachAuxiliary } from "./auxiliary";

afterEach(cleanup);

const item: PendingRequestItem = {
  kind: "permission", requestId: "one", sessionId: "b", serial: 7,
  source: "subagent", childId: "c1", surface: "chat", title: "Same name", archived: false,
};
const ref = { kind: item.kind, requestId: "one", sessionId: "b", serial: 7 };
const located = { ok: true, item, revision: 1 } as const;

function fixture(row = item) {
  type Lookup = (typeof input)["client"];
  const check = vi.fn<NonNullable<Lookup>["locatePendingRequest"]>().mockResolvedValue({ ...located, item: row });
  let resume: (() => Promise<void>) | undefined;
  const go = vi.fn();
  const refresh = vi.fn();
  const progress = vi.fn();
  const input: PendingNavigationInput = {
    client: { locatePendingRequest: check }, ready: true,
    snapshot: { revision: 1, items: [row] }, refresh,
    activeId: "a", auxId: undefined, inChat: true,
    guarded: false,
    dispatch: go,
    afterConfirm: (load, fail) => {
      resume = async () => {
        try { (await load())(); }
        catch { fail(); }
        progress();
      };
    },
  };
  const { result, rerender, unmount } = renderHook(usePendingNavigation, { initialProps: input });
  act(() => result.current.cards!.open());
  const select = () => result.current.locate(row);
  return { nav: () => result.current, select, check, go, refresh, progress, unmount,
    change: (patch: Partial<PendingNavigationInput>) => rerender({ ...Object.assign(input, patch) }),
    proceed: async () => { await resume!(); } };
}

it("只用四字段核对，点击后定向原卡，结算保留返回入口，离开不再定位", async () => {
  const f = fixture();
  await act(f.select);
  expect(f.check).toHaveBeenCalledExactlyOnceWith(ref);
  expect(f.go).toHaveBeenCalledExactlyOnceWith(item);
  expect(f.nav().modal).toBeUndefined();
  f.change({ activeId: item.sessionId });
  expect(f.nav().cards?.target).toEqual(item);
  act(() => f.nav().cards?.arrived(ref));
  f.change({ snapshot: { revision: 2, items: [] } });
  expect(f.nav().cards?.target).toEqual(item);
  expect(f.nav().cards?.items).toEqual([]);
  f.change({ activeId: "a" });
  f.change({ activeId: item.sessionId });
  expect(f.nav().cards?.target).toBeUndefined();
});

it.each(["close", "unmount", "expire"] as const)("定位中 %s 使晚到结果失效，不跳其他同名请求", async reason => {
  let resolve!: (result: PendingRequestLocation) => void;
  const f = fixture();
  f.check.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  let first!: Promise<void>;
  act(() => { first = f.select(); void f.select(); });
  expect(f.check).toHaveBeenCalledOnce();
  if (reason === "close") act(() => f.nav().close());
  if (reason === "unmount") f.unmount();
  if (reason === "expire") f.change({ snapshot: { revision: 2, items: [{ ...item, serial: 8 }] } });
  await act(async () => { resolve(located); await first; });
  expect(f.go).not.toHaveBeenCalled();
  if (reason === "expire") expect(f.nav().modal?.error).toBe("expired");
});

it("离开编辑器确认后再次复核，已处理时不切换会话", async () => {
  const f = fixture();
  f.change({ guarded: true, inChat: false });
  await act(f.select);
  expect(f.go).not.toHaveBeenCalled();
  f.check.mockResolvedValueOnce({ ok: false, reason: "expired" });
  await act(f.proceed);
  expect(f.check).toHaveBeenCalledTimes(2);
  expect(f.go).not.toHaveBeenCalled();
  expect(f.nav().modal?.error).toEqual("expired");
});

it("归档、宿主失败、目标身份不符均可从清单重试，旧编号不能取消新定位", async () => {
  const f = fixture();
  f.check.mockResolvedValueOnce({ ...located, item: { ...item, archived: true } });
  await act(f.select);
  expect(f.nav().modal?.error).toBe("archived");
  f.check.mockRejectedValueOnce(new Error("private"));
  await act(f.select);
  expect(f.nav().modal?.error).toBe("unavailable");
  expect(f.nav().modal?.failedRef).toEqual(ref);
  f.check.mockResolvedValueOnce({ ...located, item: { ...item, surface: "aux" } });
  await act(f.select);
  expect(f.go).not.toHaveBeenCalled();
  await act(f.select);
  f.change({ activeId: "b" });
  act(() => f.nav().cards!.unavailable({ ...ref, serial: 8 }));
  expect(f.nav().modal).toBeUndefined();
  act(() => f.nav().cards!.unavailable(ref));
  expect(f.nav().modal?.error).toBe("unavailable");
});

it("辅助请求按已有会话身份复接，复用标签、保留主会话", async () => {
  const row = { ...item, surface: "aux" as const };
  const f = fixture(row);
  f.change({ auxId: row.sessionId });
  await act(f.select);
  expect(f.nav().cards?.target?.surface).toBe("aux");
  const tabs = [{ id: "aux:a", kind: "aux" as const, sessionId: "a", createdAt: 1 }];
  const next = attachAuxiliary(tabs, "b", 2);
  expect(next).toEqual([...tabs, { id: "aux:b", kind: "aux", sessionId: "b", createdAt: 2 }]);
  expect(attachAuxiliary(next, "b", 3)).toBe(next);
});

it.each([true, false])("已收到更高撤卡版本时，旧定位成功也不跳转，离开确认=%s", async guarded => {
  const f = fixture();
  let latest = 1;
  f.change({ guarded, latestRevision: () => latest });
  let reply!: (value: PendingRequestLocation) => void;
  if (guarded) await act(f.select);
  f.check.mockImplementationOnce(() => new Promise(done => { reply = done; }));
  let work!: Promise<void>;
  act(() => { work = guarded ? f.proceed() : f.select(); });
  latest = 2;
  await act(async () => { reply(located); await work; });
  expect(f.go).not.toHaveBeenCalled();
  expect(f.nav().modal?.error).toBeDefined();
});

it.each(["missing", "failed"])("原请求无法重新读取，保留原界面 %s", async reason => {
  const f = fixture();
  f.change({ canReplay: async () => {
    if (reason === "failed") throw new Error();
    return false;
  } });
  await act(f.select);
  expect(f.go).not.toHaveBeenCalled();
  expect(f.nav().modal?.error).toBe(reason === "failed" ? "unavailable" : "expired");
});

it("定位中清单变为不可用，旧回执和随后恢复均不能切走原视图", async () => {
  const f = fixture();
  let reply!: (value: PendingRequestLocation) => void;
  f.check.mockImplementationOnce(() => new Promise(done => { reply = done; }));
  let work!: Promise<void>;
  act(() => { work = f.select(); });
  f.change({ ready: false });
  await act(async () => { reply(located); await work; });
  expect(f.go).not.toHaveBeenCalled();
  f.change({ ready: true });
  expect(f.go).not.toHaveBeenCalled();
  expect(f.nav().modal?.error).toBe("unavailable");
  expect(f.nav().modal?.failedRef).toEqual(ref);
});

it("从连接状态只定位当前订阅的原卡，返回时绑定原会话与连接，不代为作答", async () => {
  const request = { ...item, kind: "question" as const, service: "index", connectionId: "srv", connectionCreatedAt: 5 };
  const row = { ...ref, kind: "question" as const };
  const link = { sessionId: item.sessionId, createdAt: 5, connectionId: "srv" };
  const f = fixture(request);
  const restore = vi.fn();
  f.change({ inChat: false, onConnections: restore });
  act(f.nav().close);
  await act(() => f.nav().locateConnection({ ...link, createdAt: 6 }, row));
  expect(f.check).not.toHaveBeenCalled();
  act(f.nav().close);
  await act(() => f.nav().locateConnection(link, row));
  expect(f.check).toHaveBeenCalledExactlyOnceWith(row);
  expect(f.go).toHaveBeenCalledExactlyOnceWith(request);
  f.change({ activeId: item.sessionId, inChat: true });
  act(() => f.nav().cards?.arrived(row));
  f.change({ snapshot: { revision: 2, items: [] } });
  const back = f.nav().cards!.backToConnections!;
  act(back);
  act(back);
  expect(restore).toHaveBeenCalledExactlyOnceWith(link);
  expect(f.nav().cards?.target).toBeUndefined();
});
