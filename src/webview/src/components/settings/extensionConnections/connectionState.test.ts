import { describe, expect, it, vi } from "vitest";
import type {
  ConnectionRow, ConnectionSession, ConnectionsSnapshot, ExtensionConnectionsApi,
} from "../../../../../shared/extensionConnectionsIpc";
import { createConnectionState, retryable, sessionRef } from "./connectionState";

const first = { sessionId: "a", createdAt: 1, title: "Same title", project: "project" };
const other = { ...first, sessionId: "b" };
const ref = sessionRef(first);
const refB = sessionRef(other);
const row: ConnectionRow = {
  connectionId: "id", version: 3, name: "doc-index", state: "failure", reason: "exhausted", users: 1,
  transport: "http", source: "project", canRetry: true, attempts: 5, changedAt: 5000, recent: [], requests: [],
};
const target = { ...ref, connectionId: row.connectionId };
function data(revision: number, rows = [row], selected: ConnectionSession | null = first): ConnectionsSnapshot {
  return { selected, sessions: [first, other], revision, rows, expired: false };
}
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function fake() {
  let changed!: (revision: number) => void;
  const off = vi.fn();
  const api = {
    listConnections: vi.fn<ExtensionConnectionsApi["listConnections"]>().mockResolvedValue(data(1)),
    retryConnection: vi.fn<ExtensionConnectionsApi["retryConnection"]>().mockResolvedValue({ ok: true }),
    connectionWorkspace: vi.fn<NonNullable<ExtensionConnectionsApi["connectionWorkspace"]>>().mockResolvedValue("/project"),
    onConnectionsChanged: vi.fn<ExtensionConnectionsApi["onConnectionsChanged"]>(cb => { changed = cb; return off; }),
  };
  return { api, off, change: (version: number) => changed(version) };
}

describe("连接状态并发与定位", () => {
  it("在途读取失败后仍处理其间到达的更高修订", async () => {
    const f = fake();
    const failed = deferred<ConnectionsSnapshot>();
    f.api.listConnections.mockResolvedValueOnce(data(1)).mockReturnValueOnce(failed.promise)
      .mockResolvedValueOnce(data(3, []));
    const store = createConnectionState(f.api, first.sessionId);
    store.connect();
    await Promise.resolve();
    f.change(2);
    f.change(3);
    failed.reject(new Error("private"));
    await vi.waitFor(() => expect(store.snapshot().data.revision).toBe(3));
    expect(store.snapshot().phase).toBe("ready");
    expect(f.api.listConnections).toHaveBeenCalledTimes(3);
  });

  it("先核实空的当前会话再定位外部目标，不短暂显示其他会话的清单", async () => {
    const f = fake();
    const next = deferred<ConnectionsSnapshot>();
    f.api.listConnections.mockResolvedValueOnce(data(1, [])).mockReturnValueOnce(next.promise);
    const store = createConnectionState(f.api, first.sessionId, { ...refB, connectionId: "id" });
    store.connect();
    await Promise.resolve();
    expect(f.api.listConnections.mock.calls).toEqual([[first.sessionId], [refB, ref]]);
    expect(store.snapshot().phase).toBe("loading");
    expect(store.snapshot().data.rows).toEqual([]);
    next.resolve(data(1, [row], other));
    await Promise.resolve();
    expect(store.snapshot().expanded).toBe("id");
    expect(store.snapshot().current).toEqual(ref);
    store.choose(first);
    await Promise.resolve();
    expect(f.api.listConnections).toHaveBeenLastCalledWith(ref);
    expect(store.snapshot().expanded).toBeUndefined();
  });

  it("首读乱序只取验证身份，连续通知合并，重用编号的新会话不能承接或标为当前", async () => {
    const f = fake();
    const initial = deferred<ConnectionsSnapshot>();
    f.api.listConnections.mockReturnValueOnce(initial.promise).mockResolvedValueOnce(data(30));
    const store = createConnectionState(f.api, first.sessionId);
    store.connect();
    for (let i = 2; i <= 30; i++) f.change(i);
    initial.resolve(data(1));
    await vi.waitFor(() => expect(store.snapshot().phase).toEqual("ready"));
    expect(f.api.listConnections.mock.calls).toEqual([[first.sessionId], [ref]]);
    const replacement = { ...first, createdAt: 2 };
    f.api.listConnections.mockResolvedValueOnce({ ...data(31, [row], replacement), sessions: [replacement] });
    f.change(31);
    await Promise.resolve();
    expect(store.snapshot().current).toBeNull();
    expect(store.snapshot().data.expired).toBe(true);
    expect(store.snapshot().data.rows).toEqual([]);
    store.choose(replacement);
    expect(f.api.listConnections).toHaveBeenLastCalledWith(sessionRef(replacement));
  });

  it("切换会话先于旧请求完成，旧失败不得改变新选择，退出后通知和结果都失效", async () => {
    const f = fake();
    const old = deferred<ConnectionsSnapshot>(), reading = deferred<ConnectionsSnapshot>();
    f.api.listConnections.mockResolvedValueOnce(data(1)).mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(data(2, [{ ...row, connectionId: "another" }], other)).mockReturnValueOnce(reading.promise);
    const store = createConnectionState(f.api, first.sessionId);
    const close = store.connect();
    await Promise.resolve();
    store.refresh();
    store.choose(other);
    await Promise.resolve();
    old.reject(new Error("private"));
    await Promise.resolve();
    expect(store.snapshot().data.selected).toEqual(other);
    expect(store.snapshot().phase).toEqual("ready");
    expect(f.api.listConnections).toHaveBeenLastCalledWith(refB, ref);
    f.change(3);
    close();
    f.change(4);
    reading.resolve(data(4));
    await Promise.resolve();
    expect(f.api.listConnections).toHaveBeenCalledTimes(4);
    expect(f.off).toHaveBeenCalledTimes(1);
    expect(store.snapshot().data.selected).toEqual(other);
  });

  it("一份有效版本只发一次重试，成功但主机暂未发新版本时仍防重复，更新后可以再次操作", async () => {
    const f = fake();
    const store = createConnectionState(f.api, first.sessionId, target);
    store.connect();
    await Promise.resolve();
    await Promise.all([store.retry(row), store.retry(row)]);
    await store.retry(row);
    expect(f.api.retryConnection).toHaveBeenCalledExactlyOnceWith({ ...target, version: 3 });
    const next = { ...row, version: 5 };
    f.api.listConnections.mockResolvedValue(data(2, [next]));
    f.change(2);
    await Promise.resolve();
    await store.retry(row);
    expect(f.api.retryConnection).toHaveBeenCalledTimes(1);
    await store.retry(next);
    expect(f.api.retryConnection).toHaveBeenLastCalledWith({ ...target, version: 5 });
  });

  it("自动尝试先于手工重试，状态读取未完成前不发布任何操作，使用者释放后不再重试", async () => {
    const f = fake();
    const wait = deferred<ConnectionsSnapshot>();
    const store = createConnectionState(f.api, first.sessionId, target);
    store.connect();
    await Promise.resolve();
    f.api.listConnections.mockReturnValueOnce(wait.promise);
    f.change(2);
    await store.retry(row);
    const retired: ConnectionRow = { ...row, version: 4, state: "idle", reason: "retired", users: 0, canRetry: false };
    wait.resolve(data(2, [retired]));
    await Promise.resolve();
    await store.retry(row);
    await store.retry(retired);
    expect(f.api.retryConnection).not.toHaveBeenCalled();
    expect(store.snapshot().data.rows).toEqual([retired]);
    expect(store.snapshot().notice).toEqual("retireUpdate");
  });

  it("仅允许有使用者且明确可重试的失败或退避项", () => {
    expect(retryable(row)).toBe(true);
    expect(retryable({ ...row, users: 0 })).toBe(false);
    expect(retryable({ ...row, canRetry: false })).toBe(false);
    for (const state of ["auth", "on", "working", "idle", "off"] as const)
      expect(retryable({ ...row, state })).toBe(false);
  });

  it("切走时旧定向重试返回失败不影响同名新连接，不装填新选择", async () => {
    const f = fake();
    const job = deferred<{ ok: boolean }>();
    f.api.retryConnection.mockReturnValueOnce(job.promise);
    const store = createConnectionState(f.api, first.sessionId, target);
    store.connect();
    await Promise.resolve();
    const retry = store.retry(row);
    f.api.listConnections.mockResolvedValueOnce(data(2, [{ ...row, connectionId: "another" }], other));
    store.choose(other);
    await Promise.resolve();
    job.reject(new Error("raw endpoint"));
    await retry;
    expect(f.api.listConnections).toHaveBeenCalledTimes(2);
    expect(store.snapshot().error).toBeUndefined();
    expect(store.snapshot().data.selected).toBe(other);
  });

  it("撤销后再次核对同一配置，仅最新项目回执可导航", async () => {
    const f = fake();
    const one = deferred<string | null>(), two = deferred<string | null>();
    f.api.connectionWorkspace.mockReturnValueOnce(one.promise).mockReturnValueOnce(two.promise);
    const disabled: ConnectionRow = { ...row, state: "off", reason: "disabled", users: 0, canRetry: false };
    f.api.listConnections.mockResolvedValue(data(1, [disabled]));
    const store = createConnectionState(f.api, first.sessionId, target);
    store.connect();
    await Promise.resolve();
    const show = vi.fn(() => true);
    const old = store.configure(disabled, show);
    store.toggle("id");
    store.toggle("id");
    const latest = store.configure(disabled, show);
    one.resolve("/old-root");
    await old;
    expect(show).not.toHaveBeenCalled();
    two.resolve("/project");
    await latest;
    expect(show).toHaveBeenCalledExactlyOnceWith("/project", row.name);
  });
});
