import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { TaskRuntimePort, TaskScope } from "@innocenceharness/plugin-task";
import {
  canonicalWorkspaceKey, createTaskMutationLock, createWorkspaceWriteLock, LOCK_ACQUIRE_ABORTED,
  openTaskRepository, taskLockRelativePath, workspaceLockRelativePath, type TaskRepository,
} from "@innocenceharness/task-workspace";
import { LiveTaskPort } from "./taskPort";

const scope: TaskScope = {
  taskId: "task-import", routeId: "main", invocationId: "import", toolName: "instruction-import",
};
const owner = { taskId: scope.taskId, routeId: "second" };

let base: string;
let root: string;
let repo: TaskRepository;
let workspacePath: string;
const taskPath = taskLockRelativePath(scope.taskId);

beforeAll(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "task-port-locks-"));
  root = path.join(base, "workspace");
  await fs.mkdir(root);
  repo = await openTaskRepository(path.join(base, "storage"), scope.taskId);
  workspacePath = workspaceLockRelativePath(await canonicalWorkspaceKey(root));
});
afterAll(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

// 等待路径会注册中止监听。立即中止该等待，让回归测试无需用墙上时钟判断“够快”。
function abortOnWait() {
  const controller = new AbortController();
  const attach = controller.signal.addEventListener.bind(controller.signal);
  vi.spyOn(controller.signal, "addEventListener").mockImplementation((event, listener, options) => {
    attach(event, listener, options);
    if (event === "abort") controller.abort();
  });
  return controller.signal;
}

it.each(["task", "workspace"])("人工导入遇到 %s 锁忙立即拒绝，普通调用仍等待，双锁按序释放", async (kind) => {
  const storage = repo.storage.locksStorage;
  const task = createTaskMutationLock(storage);
  const workspace = createWorkspaceWriteLock(storage);
  const port: TaskRuntimePort = new LiveTaskPort({
    taskId: scope.taskId, workspaceRoot: root, repository: repo, locks: { task, workspace }, log() {},
  });
  const held = kind === "task" ? await task.acquire(scope.taskId, owner) : await workspace.acquire(root, owner);
  const heldPath = kind === "task" ? taskPath : workspacePath;
  const lease = await storage.readTextFile(heldPath);
  const next = vi.spyOn(workspace, "acquire");
  try {
    const immediate = abortOnWait();
    await expect(port.acquireMutationContext(scope, immediate, "reject")).rejects.toThrow("File lock busy");
    expect(immediate.aborted).toBe(false);
    expect(next).toHaveBeenCalledTimes(kind === "task" ? 0 : 1);
    expect(await storage.readTextFile(heldPath)).toBe(lease);
    // 第二把锁忙时，第一把必须在拒绝返回前释放。
    await expect(storage.readTextFile(kind === "task" ? workspacePath : taskPath)).rejects.toMatchObject({ code: "ENOENT" });
    const pending = abortOnWait();
    await expect(port.acquireMutationContext(scope, pending)).rejects.toThrow(LOCK_ACQUIRE_ABORTED);
    expect(pending.aborted).toBe(true);
    expect(await storage.readTextFile(heldPath)).toBe(lease);
  } finally {
    next.mockRestore();
    await held[Symbol.asyncDispose]();
  }

  const fresh = await port.acquireMutationContext(scope, abortOnWait(), "reject");
  try {
    expect(fresh.taskId).toBe(scope.taskId);
    expect(fresh.workspaceKey).toBe(await canonicalWorkspaceKey(root));
  } finally {
    await fresh[Symbol.asyncDispose]();
    await fresh[Symbol.asyncDispose]();
  }
  await expect(storage.readTextFile(taskPath)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(storage.readTextFile(workspacePath)).rejects.toMatchObject({ code: "ENOENT" });
});
