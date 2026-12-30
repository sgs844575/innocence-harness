// C1 (final review): a production path creates a task. task:start
// (TaskIpcHandlers.start -> TaskCommandService.startTask) find-or-starts the
// session's task over REAL storage and a REAL git fixture, binds the
// session's sends to the task route (the onSessionTaskRoute port the host
// feeds into harnessGlue's session->route map), and re-finds the task after a
// restart (fresh bridge over the same storage recovers it live).
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { createTaskRuntimeBridge } from "./taskRuntimeBridge";
import { createTaskCommandService } from "./taskCommandService";
import { openTaskRepository } from "@innocenceharness/task-workspace";
import { turnCheckpointedEvent, turnCommittedEvent, turnPreparedEvent } from "@innocenceharness/task-core";
import { createGitAdapter } from "@innocenceharness/task-git";
import { TaskIpcHandlers } from "./taskIpcHandlers";

const execFileAsync = promisify(execFile);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  return dir;
}

async function createGitFixture(): Promise<string> {
  const root = await tempDir("ic-task-start-git-");
  const git = (args: string[]) => execFileAsync("git", args, { cwd: root, windowsHide: true });
  await git(["init", "-b", "main"]);
  await git(["config", "user.name", "Start Fixture"]);
  await git(["config", "user.email", "start@example.invalid"]);
  await git(["config", "core.autocrlf", "false"]);
  await fs.writeFile(path.join(root, "a.txt"), "committed\n", "utf8");
  await git(["add", "-A"]);
  await git(["commit", "-m", "fixture base"]);
  return root;
}

describe("task:start (C1)", () => {
  it("find-or-starts the session's task, binds the session route, and refinds it after a restart", async () => {
    const repo = await createGitFixture();
    const storageDir = await tempDir("ic-task-start-store-");
    const bindings: Array<{ sessionId: string; taskId: string; routeId: string }> = [];
    const bridge = createTaskRuntimeBridge({ taskStorageDir: storageDir });
    cleanups.push(() => bridge.disposeAll());
    const service = createTaskCommandService({
      bridge,
      taskStorageDir: storageDir,
      resolveSessionRoot: async (sessionId) => (sessionId === "s1" ? repo : undefined),
      onSessionTaskRoute: (sessionId, taskId, routeId) => bindings.push({ sessionId, taskId, routeId }),
      onEvent: () => {},
    });

    // create:true starts the session's task on the resolved workspace root.
    const started = await service.startTask({ sessionId: "s1", mode: "baseline", create: true });
    expect(started).toMatchObject({ sessionId: "s1", routeId: "main", mode: "baseline" });
    expect(bridge.listTasks()).toEqual([started!.taskId]);
    expect(bindings).toEqual([{ sessionId: "s1", taskId: started!.taskId, routeId: "main" }]);

    // create:false finds the SAME task instead of starting a second one.
    const found = await service.startTask({ sessionId: "s1", create: false });
    expect(found?.taskId).toBe(started!.taskId);
    expect(bridge.listTasks()).toHaveLength(1);

    // Unknown session probes resolve null without creating anything.
    expect(await service.startTask({ sessionId: "nope", create: false })).toBeNull();
    expect(bridge.listTasks()).toHaveLength(1);

    // A session without a workspace root cannot start (fail closed).
    await expect(service.startTask({ sessionId: "s2", create: true })).rejects.toThrow(
      "no workspace root",
    );

    // Restart: a FRESH bridge over the same storage finds the persisted task
    // and recovers it live (subsequent sends re-enter the P1 loop).
    const bridge2 = createTaskRuntimeBridge({ taskStorageDir: storageDir });
    cleanups.push(() => bridge2.disposeAll());
    const bindings2: Array<{ sessionId: string; taskId: string; routeId: string }> = [];
    const service2 = createTaskCommandService({
      bridge: bridge2,
      taskStorageDir: storageDir,
      resolveSessionRoot: async () => repo,
      onSessionTaskRoute: (sessionId, taskId, routeId) => bindings2.push({ sessionId, taskId, routeId }),
      onEvent: () => {},
    });
    const recovered = await service2.startTask({ sessionId: "s1", create: false });
    expect(recovered?.taskId).toBe(started!.taskId);
    expect(bridge2.listTasks()).toEqual([started!.taskId]);
    expect(bindings2).toEqual([{ sessionId: "s1", taskId: started!.taskId, routeId: "main" }]);
  }, 120_000);

  it("a snapshot task survives a restart readable: start returns it and getTask/listRoutes resolve from disk", async () => {
    // Regression: task:get/task:list-routes threw "task not found" for
    // persisted-but-not-live tasks (snapshot tasks can never re-live —
    // recovery is Git-only), spamming the renderer on every session switch.
    const plain = await tempDir("ic-task-start-plain-");
    await fs.writeFile(path.join(plain, "notes.txt"), "plain workspace\n", "utf8");
    const storageDir = await tempDir("ic-task-start-store2-");
    const bridge = createTaskRuntimeBridge({ taskStorageDir: storageDir });
    cleanups.push(() => bridge.disposeAll());
    const service = createTaskCommandService({
      bridge,
      taskStorageDir: storageDir,
      resolveSessionRoot: async (sessionId) => (sessionId === "s1" ? plain : undefined),
      onSessionTaskRoute: () => {},
      onEvent: () => {},
    });
    const started = await service.startTask({ sessionId: "s1", mode: "baseline", create: true });
    expect(started?.workspaceKind).toBe("snapshot");

    // Restart: fresh bridge over the same storage. Recovery is Git-only, so
    // the snapshot task stays not-live — reads must still work from disk.
    const bridge2 = createTaskRuntimeBridge({ taskStorageDir: storageDir });
    cleanups.push(() => bridge2.disposeAll());
    const service2 = createTaskCommandService({
      bridge: bridge2,
      taskStorageDir: storageDir,
      resolveSessionRoot: async () => plain,
      onSessionTaskRoute: () => {},
      onEvent: () => {},
    });
    const found = await service2.startTask({ sessionId: "s1", create: false });
    expect(found?.taskId).toBe(started!.taskId);
    expect(bridge2.listTasks()).toEqual([]); // snapshot recovery impossible by design

    const handlers = new TaskIpcHandlers({ bridge: bridge2, commandPort: service2 });
    const task = await handlers.getTask({ taskId: started!.taskId });
    expect(task).toMatchObject({ taskId: started!.taskId, sessionId: "s1", status: "ready" });
    const { routes } = await handlers.listRoutes({ taskId: started!.taskId });
    expect(routes.map((route) => route.routeId)).toEqual(["main"]);
  }, 120_000);
});


it("独立任务重启时保留检查点之后导入的指令、手改、删除与索引", async () => {
  const repo = await createGitFixture();
  const storage = await tempDir("task-instruction-restart-");
  const original = path.join(repo, "AGENTS.md");
  await fs.writeFile(original, "First.\r\n", "utf8");
  await fs.writeFile(path.join(repo, "notes.txt"), "Notes.", "utf8");
  const first = createTaskRuntimeBridge({ taskStorageDir: storage });
  cleanups.unshift(() => first.disposeAll());
  const handle = await first.start({ mode: "isolated", workspaceRoot: repo, sessionId: "session" });
  const dir = handle.workspaceRoot;
  const taskFile = path.join(dir, "AGENTS.md");
  const index = async () => (await execFileAsync("git", ["ls-files", "--stage"], { cwd: dir, windowsHide: true })).stdout;
  await fs.appendFile(taskFile, "Added later.", "utf8");
  await fs.writeFile(path.join(dir, "a.txt"), "manual", "utf8");
  await fs.unlink(path.join(dir, "notes.txt"));
  const before = await index();
  await first.disposeAll();
  for (let pass = 0; pass < 2; pass++) {
    const bridge = createTaskRuntimeBridge({ taskStorageDir: storage });
    cleanups.unshift(() => bridge.disposeAll());
    const service = createTaskCommandService({
      bridge, taskStorageDir: storage, resolveSessionRoot: async () => repo, onEvent: () => {},
    });
    const recovered = await service.startTask({ sessionId: "session", create: false });
    expect(recovered?.taskId).toBe(handle.taskId);
    expect(bridge.get(handle.taskId)?.workspaceRoot).toBe(dir);
    expect(await fs.readFile(taskFile, "utf8")).toBe("First.\r\nAdded later.");
    expect(await fs.readFile(path.join(dir, "a.txt"), "utf8")).toBe("manual");
    await expect(fs.stat(path.join(dir, "notes.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await index()).toBe(before);
    expect(await fs.readFile(original, "utf8")).toBe("First.\r\n");
    await bridge.disposeAll();
  }
}, 120_000);

it("并发恢复同一任务只执行一次，失败后可重试，关闭等候在途恢复并释放监视器", async () => {
  const repo = await createGitFixture();
  const storage = await tempDir("task-concurrent-restart-");
  const first = createTaskRuntimeBridge({ taskStorageDir: storage });
  cleanups.unshift(() => first.disposeAll());
  const { taskId } = await first.start({ mode: "isolated", workspaceRoot: repo });
  await first.disposeAll();
  const current = createGitAdapter();
  let attempts = 0;
  let failing = true;
  const bridge = createTaskRuntimeBridge({
    taskStorageDir: storage, git: {
      ...current,
      async recoverWorktree(input) {
        attempts++;
        if (failing) throw new Error("Cannot recover");
        return current.recoverWorktree(input);
      },
    },
  });
  cleanups.unshift(() => bridge.disposeAll());
  const results = await Promise.allSettled([bridge.recoverTask(taskId), bridge.recoverTask(taskId)]);
  expect(results.map(entry => entry.status)).toEqual(["rejected", "rejected"]);
  expect(attempts).toBe(1);
  expect(bridge.listTasks()).toEqual([]);
  failing = false;
  await Promise.all([bridge.recoverTask(taskId), bridge.disposeAll()]);
  expect(attempts).toBe(2);
  expect(bridge.listTasks()).toEqual([]);
}, 120_000);


it("打开离线任务先完成恢复才扫描变更，不能把缺失的工作树当作用户删除", async () => {
  const repo = await createGitFixture();
  const storage = await tempDir("task-offline-restart-");
  const first = createTaskRuntimeBridge({ taskStorageDir: storage });
  cleanups.unshift(() => first.disposeAll());
  const handle = await first.start({ sessionId: "session", workspaceRoot: repo, mode: "isolated" });
  await first.disposeAll();
  const source = path.resolve(storage, "worktrees", handle.taskId);
  expect(path.resolve(handle.workspaceRoot)).toBe(source);
  await fs.rename(source, path.join(storage, "offline"));
  const bridge = createTaskRuntimeBridge({ taskStorageDir: storage });
  cleanups.unshift(() => bridge.disposeAll());
  const service = createTaskCommandService({
    bridge, taskStorageDir: storage, resolveSessionRoot: async () => repo, onEvent: () => {},
  });
  const found = await service.startTask({ sessionId: "session", create: false });
  expect(found?.taskId).toBe(handle.taskId);
  expect(bridge.get(handle.taskId)?.workspaceRoot).toBe(handle.workspaceRoot);
  expect(await fs.readFile(path.join(source, "a.txt"), "utf8")).toBe("committed\n");
  expect(await fs.readFile(path.join(storage, "offline", "a.txt"), "utf8")).toBe("committed\n");
}, 120_000);


it("按需恢复失败仍标记任务归属，明确重试成功后按实际活动路由绑定", async () => {
  const repo = await createGitFixture();
  const storage = await tempDir("task-retry-");
  const first = createTaskRuntimeBridge({ taskStorageDir: storage });
  cleanups.unshift(() => first.disposeAll());
  const handle = await first.start({ sessionId: "session", workspaceRoot: repo, mode: "isolated" });
  await first.disposeAll();
  const git = createGitAdapter();
  let blocked = true;
  const bridge = createTaskRuntimeBridge({ taskStorageDir: storage, git: {
    ...git,
    recoverWorktree(input) {
      if (blocked) throw new Error("Invalid worktree");
      return git.recoverWorktree(input);
    },
  } });
  cleanups.unshift(() => bridge.disposeAll());
  const bindings: string[] = [], observed: string[] = [];
  const deps = {
    bridge, taskStorageDir: storage, resolveSessionRoot: async () => repo,
    onPersistedSession: (id: string) => observed.push(id),
    onSessionTaskRoute: (id: string, task: string, route: string) => bindings.push([id, task, route].join("/")),
  };
  const service = createTaskCommandService(deps);
  await expect(service.startTask({ sessionId: "session" })).rejects.toThrow("Invalid worktree");
  expect(observed).toContain("session");
  expect(bindings).toEqual([]);
  expect(bridge.listTasks()).toEqual([]);
  blocked = false;
  await service.recoverTask(handle.taskId);
  expect(bindings).toEqual(["session/" + handle.taskId + "/main"]);
  expect(bridge.getRoute(handle.taskId, "main")?.workspaceRoot).toBe(handle.workspaceRoot);
}, 120_000);

it("切换到分叉工作树后重新打开会话，指令和后续输入仍归属活动分叉", async () => {
  const repo = await createGitFixture();
  const storage = await tempDir("task-reopen-branch-");
  const bridge = createTaskRuntimeBridge({ taskStorageDir: storage });
  cleanups.unshift(() => bridge.disposeAll());
  const bindings: string[] = [];
  const service = createTaskCommandService({
    bridge, taskStorageDir: storage, resolveSessionRoot: async () => repo,
    onSessionTaskRoute: (_session, _task, route) => bindings.push(route),
  });
  const sessionId = "switch-case";
  const { taskId, routeId } = await bridge.start({ sessionId, workspaceRoot: repo, mode: "isolated" });
  const repository = await openTaskRepository(storage, taskId);
  const checkpointId = "at-prompt", turnId = "turn";
  const hash = (await repository.objects.put(new TextEncoder().encode("fork"))).key;
  const files = [{ path: "a.txt", hash, exists: true, binary: false, mode: 0o100644 }];
  await repository.writeCheckpoint({ taskId, checkpointId, turnId, routeId, files });
  await repository.append([
    turnCheckpointedEvent({ checkpointId, routeId, turnId, files }),
    turnPreparedEvent({ checkpointId, routeId, turnId, role: "assistant", prompt: "Retry", parentCheckpointId: checkpointId }),
    turnCommittedEvent({ checkpointId, routeId, turnId }),
  ]);
  await service.switchRoute(taskId, routeId);
  const child = await service.forkRoute({
    taskId, sessionId, sourceRouteId: routeId, sourceTurnId: turnId, mode: "retry-assistant", routeName: "child",
  });
  expect(bindings.at(-1)).toBe(child.routeId);
  expect(await service.startTask({ sessionId, create: false })).toMatchObject({ routeId: child.routeId });
  for (const target of [child.routeId, routeId]) {
    await service.switchRoute(taskId, target);
    expect(bindings.at(-1)).toBe(target);
    const result = await service.startTask({ sessionId, create: false });
    expect(result).toMatchObject({ activeRouteId: target, routeId: target });
    expect(bindings.at(-1)).toBe(target);
  }
}, 120_000);

it("任务事件暂不可用时按可信任务头标记归属，不创建替代任务", async () => {
  const repo = await createGitFixture();
  const storage = await tempDir("task-head-restart-");
  const first = createTaskRuntimeBridge({ taskStorageDir: storage });
  cleanups.unshift(() => first.disposeAll());
  const { taskId } = await first.start({ sessionId: "head", workspaceRoot: repo, mode: "isolated" });
  await first.disposeAll();
  const file = path.join(storage, "tasks", taskId, "events.jsonl");
  await fs.writeFile(file, "broken\n", "utf8");
  const bridge = createTaskRuntimeBridge({ taskStorageDir: storage });
  cleanups.unshift(() => bridge.disposeAll());
  const observed: string[] = [];
  const deps = { bridge, taskStorageDir: storage, resolveSessionRoot: async () => repo,
    onPersistedSession: (id: string) => observed.push(id) };
  const service = createTaskCommandService(deps);
  await expect(service.startTask({ sessionId: "head" })).rejects.toThrow();
  expect(observed).toContain("head");
  expect(bridge.listTasks()).toHaveLength(0);
  expect(await fs.readFile(file, "utf8")).toBe("broken\n");
}, 120_000);
