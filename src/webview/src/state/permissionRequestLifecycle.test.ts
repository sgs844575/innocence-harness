import { describe, expect, it, vi } from "vitest";
import type { ChatPermissionEvent } from "../../../shared/ipc";
import { PermissionRequestLifecycle } from "./permissionRequestLifecycle";

function request(requestId: string, sessionId = "s1"): ChatPermissionEvent {
  return {
    sessionId,
    messageId: `m-${requestId}`,
    requestId,
    toolName: "Read",
    args: { path: "docs/guide.md" },
    resource: { kind: "path", action: "read", scope: "docs/guide.md" },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

describe("PermissionRequestLifecycle", () => {
  it("补卡中原队列最后一个请求被撤下，保留仍等待的其他快照请求与新请求", async () => {
    const owner = new PermissionRequestLifecycle();
    const restoring = deferred<ChatPermissionEvent[]>();
    owner.upsert("s1", request("old"));
    const restore = owner.restore("s1", () => restoring.promise);
    owner.settle("s1", "old");
    owner.upsert("s1", request("live"));
    restoring.resolve([request("old"), request("saved")]);
    await restore;
    expect(owner.requests("s1").map(item => item.requestId)).toEqual(["live", "saved"]);
  });

  it("已结束的回复不会由在途审批回放复活，后续草稿同步不受影响", async () => {
    const owner = new PermissionRequestLifecycle();
    const restoring = deferred<ChatPermissionEvent[]>();
    const restore = owner.restore("s1", () => restoring.promise);
    owner.upsert("s1", request("done"));
    owner.upsert("s1", request("next"));
    owner.setNote("s1", "next", "stay");
    owner.endTurn("s1", "m-done");
    restoring.resolve([request("done"), { ...request("old"), messageId: "m-done" }]);
    await restore;
    expect(owner.requests("s1").map(item => item.requestId)).toEqual(["next"]);
    expect(owner.snapshot("s1").permissionNotes).toEqual({ next: "stay" });
  });

  it("只保留活跃请求，结算后删除草稿与空会话", () => {
    const owner = new PermissionRequestLifecycle();
    owner.upsert("s1", request("r1"));
    owner.upsert("s1", request("r2"));
    owner.setNote("s1", "r1", "第一份");
    owner.setNote("s1", "r2", "第二份");
    owner.setDenialOpen("s1", "r2", true);
    expect(owner.requestCount).toBe(2);

    owner.settle("s1", "r2");
    expect(owner.snapshot("s1")).toEqual({
      permissionNotes: { r1: "第一份" },
      permissionDenialOpen: {},
    });
    owner.settle("s1", "r1");
    expect(owner.size).toBe(0);
    expect(owner.requestCount).toBe(0);
    expect(owner.snapshot("s1")).toEqual({ permissionNotes: {}, permissionDenialOpen: {} });
  });

  it("away 结算也清除该会话草稿，不影响另一个可见会话", () => {
    const owner = new PermissionRequestLifecycle();
    owner.upsert("s1", request("r1"));
    owner.upsert("s2", request("r2", "s2"));
    owner.setNote("s1", "r1", "旧会话");
    owner.setNote("s2", "r2", "当前会话");
    const listener = vi.fn();
    owner.onSettled(listener);

    owner.settle("s1", "r1");
    expect(listener).toHaveBeenCalledWith({ sessionId: "s1", requestId: "r1" });
    expect(owner.snapshot("s1").permissionNotes).toEqual({});
    expect(owner.snapshot("s2").permissionNotes).toEqual({ r2: "当前会话" });
  });

  it("权威空恢复删除草稿；失败恢复保留仍有效请求", async () => {
    const owner = new PermissionRequestLifecycle();
    owner.upsert("s1", request("r1"));
    owner.setNote("s1", "r1", "保留");
    await expect(owner.restore("s1", async () => { throw new Error("offline"); })).resolves.toBeUndefined();
    expect(owner.snapshot("s1").permissionNotes).toEqual({ r1: "保留" });

    await owner.restore("s1", async () => []);
    expect(owner.requests("s1")).toEqual([]);
    expect(owner.snapshot("s1")).toEqual({ permissionNotes: {}, permissionDenialOpen: {} });
  });

  it("丢弃恢复期间已结算 id 的迟到快照", async () => {
    const owner = new PermissionRequestLifecycle();
    const restoring = deferred<ChatPermissionEvent[]>();
    owner.upsert("s1", request("r1"));
    owner.setNote("s1", "r1", "旧草稿");
    const restore = owner.restore("s1", () => restoring.promise);
    owner.settle("s1", "r1");
    restoring.resolve([request("r1")]);
    await restore;
    expect(owner.snapshot("s1")).toEqual({ permissionNotes: {}, permissionDenialOpen: {} });
    expect(owner.requests("s1")).toEqual([]);
    expect(owner.requestCount).toBe(0);
  });

  it("恢复合并在途到达的新请求，且同一会话只保留一个拒绝编辑焦点", async () => {
    const owner = new PermissionRequestLifecycle();
    const restoring = deferred<ChatPermissionEvent[]>();
    const restore = owner.restore("s1", () => restoring.promise);
    owner.upsert("s1", request("live"));
    owner.setNote("s1", "live", "在途草稿");
    restoring.resolve([request("saved")]);
    await restore;
    expect(owner.hasRequest("s1", "live")).toBe(true);
    expect(owner.hasRequest("s1", "saved")).toBe(true);
    expect(owner.snapshot("s1").permissionNotes).toEqual({ live: "在途草稿" });

    owner.setDenialOpen("s1", "live", true);
    owner.setDenialOpen("s1", "saved", true);
    expect(owner.snapshot("s1").permissionDenialOpen).toEqual({ saved: true });
  });

  it("同一会话重复恢复只保留最新快照和在途新到达", async () => {
    const owner = new PermissionRequestLifecycle();
    const first = deferred<ChatPermissionEvent[]>();
    const second = deferred<ChatPermissionEvent[]>();
    const restoreFirst = owner.restore("s1", () => first.promise);
    const restoreSecond = owner.restore("s1", () => second.promise);
    owner.upsert("s1", request("live"));
    second.resolve([request("latest")]);
    await restoreSecond;
    first.resolve([request("stale")]);
    await restoreFirst;
    expect(owner.requests("s1").map((entry) => entry.requestId).sort()).toEqual(["latest", "live"]);
  });

  it("dispose 清除所有会话、守卫与订阅", async () => {
    const owner = new PermissionRequestLifecycle();
    const restoring = deferred<ChatPermissionEvent[]>();
    const restore = owner.restore("s1", () => restoring.promise);
    owner.upsert("s1", request("r1"));
    owner.setNote("s1", "r1", "草稿");
    const listener = vi.fn();
    owner.onSettled(listener);
    owner.dispose();
    restoring.resolve([request("r1")]);
    await restore;
    expect(owner.size).toBe(0);
    expect(owner.requestCount).toBe(0);
    owner.settle("s1", "r1");
    expect(listener).not.toHaveBeenCalled();
  });
});
