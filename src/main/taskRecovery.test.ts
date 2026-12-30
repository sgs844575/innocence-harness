import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCheckpoint, createRoute, reduceTask, routeAttachedEvent, taskCreatedEvent, taskWorktreePath, toTaskHead,
  type Checkpoint, type Route, type TaskCreatedEvent, type TaskHead,
} from "@innocenceharness/task-core";
import { createGitAdapter, type GitBaseline, type RecoverWorktreeInput, type WorktreeLease } from "@innocenceharness/task-git";
import { createWorkspaceWatcher, openTaskRepository } from "@innocenceharness/task-workspace";
import { createTaskRuntimeBridge, type TaskRuntimeBridge } from "./taskRuntimeBridge";

vi.mock("@innocenceharness/task-workspace", async (original) => {
  const actual = await original<typeof import("@innocenceharness/task-workspace")>();
  return {
    ...actual,
    openTaskRepository: vi.fn(actual.openTaskRepository),
    createWorkspaceWatcher: vi.fn(actual.createWorkspaceWatcher),
  };
});

function gate() {
  let open!: () => void;
  const reached = new Promise<void>((resolve) => { open = resolve; });
  return { open, reached };
}

const taskId = "restart";
const commit = "a".repeat(40);
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.mocked(createWorkspaceWatcher).mockReset();
  vi.mocked(openTaskRepository).mockReset();
});

interface Records {
  created: TaskCreatedEvent;
  baseline: GitBaseline;
  head: TaskHead;
  main: Checkpoint;
  child: Route;
  forkPoint: Checkpoint;
  unrelated: string;
}

async function fixture(
  options: { mode?: "baseline" | "isolated"; snapshot?: boolean; fork?: boolean } = {},
  patch?: (records: Records) => void,
) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "task-recover-"));
  cleanups.push(() => fs.rm(temp, { recursive: true, force: true, maxRetries: 2 }));
  const taskStorageDir = path.join(temp, "storage");
  const worktreeDir = path.join(temp, "trees");
  const root = path.join(temp, "user");
  const unrelated = path.join(temp, "another");
  const mode = options.mode ?? "isolated";
  const projectPath = "src/project";
  const mainPath = taskWorktreePath(worktreeDir, taskId);
  const project = path.join(root, projectPath);
  const effective = path.join(mode === "isolated" ? mainPath : root, projectPath);
  const forkRoot = path.join(taskWorktreePath(worktreeDir, taskId, "fork"), projectPath);
  for (const dir of [project, unrelated, effective, forkRoot]) await fs.mkdir(dir, { recursive: true });
  const baseline: GitBaseline = { root: await fs.realpath(root), headCommit: commit, projectPath, entries: [], branch: null };
  const created = taskCreatedEvent({
    taskId, sessionId: "owner", workspaceKind: options.snapshot ? "snapshot" : "git",
    workspaceRoot: effective, mode, routeId: "primary", baselineCheckpointId: "start",
    baseCommit: options.snapshot ? undefined : commit,
  });
  const main = createCheckpoint({ taskId, routeId: "primary", checkpointId: "start" });
  const child = createRoute({
    routeId: "fork", parentRouteId: "primary", checkpointId: "at-turn", workspaceRoot: forkRoot, baseCommit: commit,
  });
  const forkPoint = createCheckpoint({ taskId, routeId: "primary", checkpointId: "at-turn" });
  const head = toTaskHead(reduceTask([created]));
  patch?.({ created, baseline, head, main, child, forkPoint, unrelated });
  const repo = await openTaskRepository(taskStorageDir, taskId);
  // 每例只初始化一次临时私有目录的权限。事件、任务头和检查点仍从真实文件读取。
  vi.mocked(openTaskRepository).mockImplementation(async (base, id) => {
    if (base !== taskStorageDir || id !== taskId) throw new Error("Unexpected task storage");
    return repo;
  });
  await repo.append(options.fork ? [created, routeAttachedEvent({ route: child })] : [created]);
  await repo.writeTaskHead(head);
  if (!options.snapshot) await repo.storage.storage.writeFileAtomic("baseline.json", JSON.stringify(baseline));
  await repo.storage.storage.writeFileAtomic("checkpoints/start.json", JSON.stringify(main));
  await repo.storage.storage.writeFileAtomic("checkpoints/at-turn.json", JSON.stringify(forkPoint));
  const recover = vi.fn(async (input: RecoverWorktreeInput): Promise<WorktreeLease> => ({
    repoRoot: input.root, path: input.path, baseCommit: input.baseCommit, leaseId: "lease",
  }));
  const close = vi.fn(async (_lease: WorktreeLease) => {});
  const destroy = vi.fn(async (_lease: WorktreeLease) => {});
  const git = { ...createGitAdapter(), recoverWorktree: recover, closeLease: close, destroyWorktree: destroy };
  const bridge = createTaskRuntimeBridge({ taskStorageDir, worktreeDir, git });
  cleanups.push(() => bridge.disposeAll());
  return { bridge, taskStorageDir, worktreeDir, git, recover, close, destroy, mainPath, effective, project };
}

async function assertAbsent(bridge: TaskRuntimeBridge) {
  expect(bridge.get(taskId)).toBeUndefined();
  expect(bridge.getRoute(taskId, "primary")).toBeUndefined();
  expect(bridge.listTasks()).toEqual([]);
  expect(await bridge.durableRouteRoot(taskId, "primary")).toBeUndefined();
}

describe("恢复与释放互斥", () => {
  it.each(["release", "delete"] as const)("进入 %s 即同步隐藏；等待租约收尾时拒绝新恢复，退出也必须等它", async (kind) => {
    const { bridge, recover, close, destroy } = await fixture();
    await bridge.recoverTask(taskId);
    const gateIn = gate(), finish = gate();
    const stop = kind === "release" ? close : destroy;
    stop.mockImplementation(async () => { gateIn.open(); await finish.reached; });
    const release = kind === "release" ? bridge.releaseTask : bridge.deleteTask;
    const first = release(taskId);
    try {
      expect(bridge.get(taskId)).toBeUndefined();
      await gateIn.reached;
      const other = release(taskId);
      await expect(bridge.recoverTask(taskId)).rejects.toThrow();
      await assertAbsent(bridge);
      let ended = false;
      const disposing = bridge.disposeAll().then(() => { ended = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(ended).toBe(false);
      finish.open();
      await Promise.all([first, other, disposing]);
      expect(stop).toHaveBeenCalledOnce();
      expect(recover).toHaveBeenCalledOnce();
      expect(createWorkspaceWatcher).toHaveBeenCalledOnce();
    } finally {
      finish.open();
      await first;
    }
  });

  it("释放中再删除不会并发销毁，结束后可以显式重试", async () => {
    const { bridge, close, destroy, recover } = await fixture();
    await bridge.recoverTask(taskId);
    const gateIn = gate(), finish = gate();
    let closed = false;
    close.mockImplementationOnce(async () => { gateIn.open(); await finish.reached; closed = true; });
    const observed: boolean[] = [];
    destroy.mockImplementation(async () => { observed.push(closed); });
    const releasing = bridge.releaseTask(taskId);
    try {
      await gateIn.reached;
      const deleting = bridge.deleteTask(taskId);
      const repeated = bridge.deleteTask(taskId);
      await expect(bridge.recoverTask(taskId)).rejects.toThrow();
      finish.open();
      await Promise.all([releasing, deleting, repeated]);
      expect(observed).toEqual([true]);
      await bridge.recoverTask(taskId);
      expect(recover).toHaveBeenCalledTimes(2);
      expect(bridge.get(taskId)?.workspaceRoot).toBeTruthy();
    } finally {
      finish.open();
      await releasing;
    }
  });

  it("恢复中途关闭，已获取的租约需要收尾且不得新开监视器", async () => {
    const { bridge, recover, close } = await fixture();
    const gateIn = gate(), finish = gate();
    const original = recover.getMockImplementation()!;
    recover.mockImplementationOnce(async (input) => {
      gateIn.open();
      await finish.reached;
      return original(input);
    });
    const recovering = bridge.recoverTask(taskId);
    try {
      await gateIn.reached;
      const ending = bridge.disposeAll();
      const again = bridge.disposeAll();
      finish.open();
      await Promise.all([recovering, ending, again]);
      expect(close).toHaveBeenCalledOnce();
      expect(createWorkspaceWatcher).not.toHaveBeenCalled();
      await assertAbsent(bridge);
    } finally {
      finish.open();
    }
  });

  it("租约返回后即使监视器构造失败也要释放，可在修复后重试", async () => {
    const { bridge, close, recover } = await fixture();
    vi.mocked(createWorkspaceWatcher).mockImplementationOnce(() => { throw new Error("watcher unavailable"); });
    await expect(bridge.recoverTask(taskId)).rejects.toThrow("watcher unavailable");
    expect(close).toHaveBeenCalledOnce();
    await assertAbsent(bridge);
    await bridge.recoverTask(taskId);
    expect(recover).toHaveBeenCalledTimes(2);
  });

  it("单任务释放截断尚未完成的恢复，未发布租约已关停才允许再次恢复", async () => {
    const { bridge, recover, close } = await fixture();
    const started = gate(), finish = gate();
    const original = recover.getMockImplementation()!;
    recover.mockImplementationOnce(async (input) => {
      started.open();
      await finish.reached;
      return original(input);
    });
    const loading = bridge.recoverTask(taskId);
    await started.reached;
    const stopping = bridge.releaseTask(taskId);
    const blocked = bridge.recoverTask(taskId);
    finish.open();
    await expect(blocked).rejects.toThrow();
    await Promise.all([stopping, loading]);
    expect(close).toHaveBeenCalledOnce();
    expect(createWorkspaceWatcher).not.toHaveBeenCalled();
    await assertAbsent(bridge);
    await bridge.recoverTask(taskId);
    expect(createWorkspaceWatcher).toHaveBeenCalledOnce();
  });
});

describe("路由与检查点归属", () => {
  const bad: [string, (d: Records) => void][] = [
    ["任务编号", ({ created }) => { created.taskId = "foreign"; }],
    ["头部归属", ({ head }) => { head.sessionId = "foreign"; }],
    ["检查点编号", ({ main }) => { main.checkpointId = "foreign"; }],
    ["检查点任务", ({ main }) => { main.taskId = "foreign"; }],
    ["检查点路由", ({ main }) => { main.routeId = "foreign"; }],
    ["主路由没有基准", ({ created }) => { delete created.baseCommit; }],
    ["分支没有基准", ({ child }) => { delete child.baseCommit; }],
    ["基准文件没有提交", ({ baseline }) => { baseline.headCommit = null; }],
    ["分支提交不属于原基准", ({ child }) => { child.baseCommit = "b".repeat(40); }],
    ["无提交且指向任意目录", ({ child, unrelated }) => { child.workspaceRoot = unrelated; delete child.baseCommit; }],
    ["分支检查点来自其他任务", ({ forkPoint }) => { forkPoint.taskId = "foreign"; }],
    ["未知父路由", ({ child }) => { child.parentRouteId = "missing"; }],
  ];
  it.each(bad)("拒绝%s，不发布任一路由或向调用方返回未恢复目录", async (_label, patch) => {
    const { bridge, recover } = await fixture({ fork: true }, patch);
    await expect(bridge.recoverTask(taskId)).rejects.toThrow();
    await assertAbsent(bridge);
    expect(await bridge.durableRouteRoot(taskId, "fork")).toBeUndefined();
    expect(recover).not.toHaveBeenCalled();
    expect(createWorkspaceWatcher).not.toHaveBeenCalled();
  });

  it("普通仓库的主路由必须与用户基准项目一致", async () => {
    const { bridge } = await fixture({ mode: "baseline" }, ({ created, head, unrelated }) => {
      head.workspaceRoot = created.workspaceRoot = unrelated;
    });
    await expect(bridge.recoverTask(taskId)).rejects.toThrow();
    await assertAbsent(bridge);
  });

  it("普通仓库兼容短目录，恢复分叉时只用其登记租约和源路由检查点", async () => {
    const { bridge, recover, effective } = await fixture({ mode: "baseline", fork: true });
    expect(await bridge.durableRouteRoot(taskId, "primary")).toBeUndefined();
    await bridge.recoverTask(taskId);
    expect(recover).toHaveBeenCalledOnce();
    expect(recover.mock.calls[0][0]).toMatchObject({ preserveExisting: true, baseCommit: commit });
    expect(bridge.getRoute(taskId, "primary")?.workspaceRoot).toBe(effective);
    expect(bridge.getRoute(taskId, "fork")?.baselineCheckpointId).toBe("start");
  });

  it("未恢复与恢复失败的工作树都不能直接用于读文件、终端或外部编辑器", async () => {
    const { bridge, recover } = await fixture();
    await assertAbsent(bridge);
    recover.mockRejectedValueOnce(new Error("offline"));
    await expect(bridge.recoverTask(taskId)).rejects.toThrow("offline");
    await assertAbsent(bridge);
    await bridge.recoverTask(taskId);
    expect(await bridge.durableRouteRoot(taskId, "primary")).toBe(bridge.get(taskId)?.workspaceRoot);
  });

  it("普通快照主路由允许只读回退，但必须有可确认的检查点", async () => {
    const { bridge, effective, taskStorageDir } = await fixture({ mode: "baseline", snapshot: true });
    expect(await bridge.durableRouteRoot(taskId, "primary")).toBe(effective);
    const repo = await openTaskRepository(taskStorageDir, taskId);
    await repo.writeCheckpoint(createCheckpoint({ checkpointId: "start", taskId: "other" }));
    expect(await bridge.durableRouteRoot(taskId, "primary")).toBeUndefined();
  });

  it("受管目录换用长路径后仍能复算原来的工作树和项目路径", async () => {
    const { git, worktreeDir, taskStorageDir, effective, recover } = await fixture();
    const bridge = createTaskRuntimeBridge({ taskStorageDir, worktreeDir: await fs.realpath(worktreeDir), git });
    cleanups.push(() => bridge.disposeAll());
    await bridge.recoverTask(taskId);
    expect(bridge.get(taskId)?.workspaceRoot).toBe(effective);
    expect(recover.mock.calls[0][0].path).toBe(path.join(await fs.realpath(worktreeDir), taskId));
  });

  it("不接纳指向其他工作树的返回租约，校验失败也关闭已取得的租约", async () => {
    const { bridge, close, recover, project } = await fixture();
    const invalid = { repoRoot: project, path: project, baseCommit: commit, leaseId: "wrong" };
    recover.mockResolvedValueOnce(invalid);
    await expect(bridge.recoverTask(taskId)).rejects.toThrow();
    expect(close).toHaveBeenCalledExactlyOnceWith(invalid);
    expect(createWorkspaceWatcher).not.toHaveBeenCalled();
    await assertAbsent(bridge);
  });

  it("拒绝将受管工作树改为普通快照后绕过恢复直接读取", async () => {
    const { bridge } = await fixture({ snapshot: true }, ({ created, head }) => {
      created.mode = head.mode = "baseline";
    });
    // 将两处模式都改成普通快照仍不允许取受管工作树作用户工作区。
    await assertAbsent(bridge);
  });
});
