import { describe, expect, it, vi } from "vitest";
import type { HookHistoryApi, HookHistoryRow, HookHistorySnapshot } from "../../../../../shared/hookHistoryIpc";
import { createHistoryState, refOf } from "./historyState";

const chat = { sessionId: "a", createdAt: 1, title: "Same title" };
const other = { ...chat, sessionId: "b" };
const run: HookHistoryRow = {
  id: "1", status: "ok", event: "turnEnd", startedAt: 1, source: "project", feedback: "pending", clearToken: "x",
};
function result(revision: number, rows = [run]): HookHistorySnapshot {
  return { revision, rows, sessions: [chat, other], selected: chat, expired: false };
}
function deferred() {
  let resolve!: (snapshot: HookHistorySnapshot) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<HookHistorySnapshot>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function setup() {
  let notice!: (revision: number) => void;
  const api = {
    readHookHistory: vi.fn<HookHistoryApi["readHookHistory"]>().mockResolvedValue(result(1)),
    clearHookHistory: vi.fn<HookHistoryApi["clearHookHistory"]>(),
    onHookHistoryChanged: vi.fn<HookHistoryApi["onHookHistoryChanged"]>(callback => {
      notice = callback;
      return () => {};
    }),
  };
  const store = createHistoryState(api, "a");
  return { ...api, store, view: store.snapshot, change: (revision: number) => notice(revision) };
}

describe("执行记录身份与更新顺序", () => {
  it("首读期间变化用原身份再读，重新打开页签也不能仅按编号承接", async () => {
    const s = setup();
    const start = deferred();
    s.readHookHistory.mockReturnValueOnce(start.promise).mockResolvedValue(result(4));
    const leave = s.store.connect();
    s.change(2);
    s.change(4);
    expect(s.readHookHistory).toHaveBeenCalledTimes(1);
    start.resolve(result(1));
    await vi.waitFor(() => expect(s.view().data.revision).toBe(4));
    expect(s.readHookHistory).toHaveBeenLastCalledWith(refOf(chat));
    leave();
    s.store.connect();
    expect(s.readHookHistory).toHaveBeenLastCalledWith(refOf(chat));
  });

  it("同一会话并发通知合并，待验证的新版本不能提交旧清除", async () => {
    const s = setup();
    s.store.connect();
    await Promise.resolve();
    s.store.ask();
    const wait = deferred();
    s.readHookHistory.mockReturnValueOnce(wait.promise)
      .mockResolvedValueOnce({ ...result(150), expired: true, selected: null, sessions: [other] });
    for (let i = 2; i <= 150; i++) s.change(i);
    expect(s.readHookHistory).toHaveBeenCalledTimes(2);
    await s.store.clear();
    expect(s.clearHookHistory).not.toHaveBeenCalled();
    wait.resolve(result(2));
    await vi.waitFor(() => expect(s.view().data.expired).toBe(true));
    expect(s.readHookHistory).toHaveBeenCalledTimes(3);
    expect(s.view().confirm).toBeUndefined();
    expect(s.view().data.rows).toHaveLength(0);
  });

  it("有效选择优先于旧读取的成功或失败，重复编号的新会话不得承接", async () => {
    const s = setup();
    s.store.connect();
    await Promise.resolve();
    const wait = deferred();
    s.readHookHistory.mockReturnValueOnce(wait.promise).mockResolvedValueOnce({
      ...result(3, []), selected: other,
    });
    s.change(2);
    s.store.choose(other);
    await Promise.resolve();
    wait.reject(new Error("late"));
    await Promise.resolve();
    expect(s.view().data.selected).toEqual(other);
    expect(s.view().phase).toEqual("ready");
    s.readHookHistory.mockResolvedValueOnce({ ...result(4), selected: { ...other, createdAt: 2 } });
    s.change(4);
    await Promise.resolve();
    expect(s.view().data.expired).toBe(true);
    expect(s.view().data.rows).toEqual([]);
    expect(s.view().data.selected).toBeNull();
  });

  it("清除进行中收到删除通知会撤销旧确认，迟到成功不能影响新会话", async () => {
    const s = setup();
    s.store.connect();
    await Promise.resolve();
    s.store.ask();
    const write = deferred();
    s.clearHookHistory.mockReturnValueOnce(write.promise);
    const done = s.store.clear();
    s.readHookHistory.mockResolvedValueOnce({ ...result(3), expired: true, selected: null, sessions: [other] })
      .mockResolvedValueOnce({ ...result(4, [run]), selected: other });
    s.change(3);
    await Promise.resolve();
    expect(s.view().confirm).toBeUndefined();
    expect(s.view().data.expired).toBe(true);
    s.store.choose(other);
    await Promise.resolve();
    write.resolve(result(2, []));
    await done;
    expect(s.view().data.selected).toEqual(other);
    expect(s.view().data.rows).toEqual([run]);
    expect(s.view().notice).toBeUndefined();
  });

  it("部分凭证淘汰后按宿主实际清除量提示，旧回执不可覆盖更新的清单", async () => {
    const s = setup();
    const kept = { ...run, id: "3", clearToken: "z" };
    s.readHookHistory.mockResolvedValueOnce(result(1, [run, { ...run, id: "2", clearToken: "y" }]))
      .mockResolvedValueOnce(result(3, [kept]));
    s.store.connect();
    await Promise.resolve();
    s.store.ask();
    const write = deferred();
    s.clearHookHistory.mockReturnValueOnce(write.promise);
    const done = s.store.clear();
    s.change(3);
    await Promise.resolve();
    write.resolve({ ...result(2, []), cleared: 1 });
    await done;
    expect(s.view().data.rows).toEqual([kept]);
    expect(s.view().notice).toEqual({ key: "clearedOne", n: 1 });
    expect(s.clearHookHistory).toHaveBeenCalledExactlyOnceWith({ ...refOf(chat), tokens: ["x", "y"] });
  });

  it("清除已生效时，正在加载的旧清单不可复活任何已清除行", async () => {
    const s = setup();
    s.store.connect();
    await Promise.resolve();
    s.store.ask();
    const wait = deferred();
    const write = deferred();
    s.readHookHistory.mockReturnValueOnce(wait.promise);
    s.clearHookHistory.mockReturnValueOnce(write.promise);
    const done = s.store.clear();
    s.change(2);
    write.resolve(result(3, []));
    await done;
    wait.resolve(result(2, [run]));
    await Promise.resolve();
    s.change(1);
    expect(s.view().data.rows).toHaveLength(0);
    expect(s.view().data.revision).toBe(3);
  });
});
