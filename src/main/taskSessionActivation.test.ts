
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { TaskCommandService as CoreService } from "@innocenceharness/task-core";
import { openTaskRepository } from "@innocenceharness/task-workspace";
import { reduceTask, taskCreatedEvent, toTaskHead } from "@innocenceharness/task-core";
import { recoverPersistedTaskRuntimes } from "./taskRuntimeIpc";
import { createTaskSessionActivation } from "./taskSessionActivation";
import type { TaskHandle, TaskRuntimeBridge } from "./taskRuntimeBridge";

async function fixture() {
  const storage = await mkdtemp(path.join(os.tmpdir(), "task-activation-"));
  const handles = new Map<string, TaskHandle>();
  const known = vi.fn(), bind = vi.fn();
  const view = (taskId: string, activeRouteId = "main") => ({
    sessionId: "session", taskId, activeRouteId, status: "ready", workspaceKind: "git", mode: "isolated",
  });
  const start = vi.fn(async () => {
    const taskId = "task" + handles.size;
    const handle = { ...view(taskId), routeId: "main" } as unknown as TaskHandle;
    handles.set(taskId, handle);
    return handle;
  });
  const get = vi.fn(async (id: string) => view(id));
  const service = { get, switchRoute: async (_id: string, routeId: string) => ({ routeId }) } as unknown as CoreService;
  const bridge = {
    start, get: (id: string) => handles.get(id), listTasks: () => [...handles.keys()],
    getRoute: (id: string, routeId: string) => ({ ...handles.get(id), routeId }),
  } as unknown as TaskRuntimeBridge;
  const { commands } = createTaskSessionActivation({
    bridge, taskStorageDir: storage, resolveSessionRoot: async () => storage,
    onPersistedSession: known, onSessionTaskRoute: bind,
  }, service);
  return { commands, bridge, storage, get, known, bind, view, start, close: () => rm(storage, { recursive: true, force: true }) };
}

it("创建完成即认领任务，首次扫描失败仍可从原任务重开", async () => {
  const f = await fixture();
  try {
    f.get.mockRejectedValueOnce(new Error("scan"));
    await expect(f.commands.startTask({ sessionId: "session" })).rejects.toThrow("scan");
    expect(f.known).toHaveBeenCalledWith("session");
    expect(f.bind).not.toHaveBeenCalled();
    await expect(f.commands.startTask({ sessionId: "session" })).resolves.toMatchObject({ taskId: "task0" });
    expect(f.start).toHaveBeenCalledOnce();
    expect(f.bind).toHaveBeenCalledWith("session", "task0", "main");
  } finally { await f.close(); }
});

it("同一会话并发首建与重开只分配一个工作树，探测也能取到同一任务", async () => {
  const f = await fixture();
  try {
    const opened = await Promise.all([true, true, false].map(create =>
      f.commands.startTask({ sessionId: "session", create, mode: "isolated" })));
    expect(opened.map(t => t?.taskId)).toEqual(["task0", "task0", "task0"]);
    expect(f.start).toHaveBeenCalledOnce();
  } finally { await f.close(); }
});

it("晚到的旧激活视图不能覆盖已切换的分叉，后续重开可绑定最新路由", async () => {
  const f = await fixture();
  try {
    await f.commands.startTask({ sessionId: "session" });
    let reading!: () => void;
    const entered = new Promise<void>(resolve => { reading = resolve; });
    let done!: (state: ReturnType<typeof f.view>) => void;
    f.get.mockImplementationOnce(() => new Promise(resolve => { done = resolve; reading(); }));
    const slow = f.commands.startTask({ sessionId: "session" });
    await entered;
    await f.commands.switchRoute("task0", "child");
    done(f.view("task0"));
    await expect(slow).rejects.toThrow("Task route changed");
    expect(f.bind).toHaveBeenLastCalledWith("session", "task0", "child");
    f.get.mockResolvedValue(f.view("task0", "child"));
    await expect(f.commands.startTask({ sessionId: "session" })).resolves.toMatchObject({ routeId: "child" });
  } finally { await f.close(); }
});


it("启动扫描迟到的活动路由不能取代窗口已选中的分叉", async () => {
  const f = await fixture();
  try {
    await f.commands.startTask({ sessionId: "session" });
    const repo = await openTaskRepository(f.storage, "task0");
    const events = [taskCreatedEvent({
      taskId: "task0", sessionId: "session", routeId: "main", workspaceRoot: f.storage,
      mode: "baseline", workspaceKind: "git", baselineCheckpointId: "base",
    })];
    await repo.append(events);
    f.bridge.recoverTask = async () => {
      const stale = reduceTask(events);
      await f.commands.switchRoute("task0", "child");
      return stale;
    };
    await recoverPersistedTaskRuntimes({
      taskStorageDir: f.storage, bridge: f.bridge, onSessionTaskRoute: f.bind, send: () => {},
      getEditorCommand: () => "", resolveRouteRoot: async () => undefined, resolveSessionRoot: async () => f.storage,
    });
    expect(f.bind.mock.calls.map(entry => entry[2])).toEqual(["main", "child"]);
  } finally { await f.close(); }
});


it("同任务的事件和任务头归属冲突时隔离两个会话，禁止替代首建", async () => {
  const f = await fixture();
  try {
    const repo = await openTaskRepository(f.storage, "task0");
    const events = [taskCreatedEvent({
      taskId: "task0", sessionId: "events-owner", routeId: "main", workspaceRoot: f.storage,
      mode: "baseline", workspaceKind: "git", baselineCheckpointId: "base",
    })];
    await repo.append(events);
    await repo.writeTaskHead({ ...toTaskHead(reduceTask(events)), sessionId: "header-owner" });
    const recover = vi.fn(async () => reduceTask(events));
    f.bridge.recoverTask = recover;
    await recoverPersistedTaskRuntimes({
      taskStorageDir: f.storage, bridge: f.bridge, onSessionTaskRoute: f.bind,
      onPersistedSession: f.known, send: () => {}, getEditorCommand: () => "",
      resolveRouteRoot: async () => undefined, resolveSessionRoot: async () => f.storage,
    });
    const expected = ["events-owner", "header-owner"];
    expect(f.known.mock.calls.map(entry => entry[0]).sort()).toEqual(expected);
    expect(recover).not.toHaveBeenCalled();
    for (const sessionId of expected) {
      f.known.mockClear();
      await expect(f.commands.startTask({ sessionId })).rejects.toThrow("Task history");
      expect(f.known).toHaveBeenCalledWith(sessionId);
    }
    expect(f.start).not.toHaveBeenCalled();
    expect(f.bind).not.toHaveBeenCalled();
  } finally { await f.close(); }
});
