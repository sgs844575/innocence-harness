import fs from "node:fs/promises";
import path from "node:path";
import { recordedWorktreePath, isGitInternal, reduceTask, type Route, type TaskEvent, type TaskState } from "@innocenceharness/task-core";
import {
  checkedWorktreePath, resolveProjectRoot, type GitAdapter, type GitBaseline, type WorktreeLease,
} from "@innocenceharness/task-git";
import {
  createTaskMutationLock, createWorkspaceWatcher, createWorkspaceWriteLock, openTaskRepository, type TaskRepository,
} from "@innocenceharness/task-workspace";
import { LiveTaskPort } from "./taskPort";
import type { LiveRoute, LiveTask, TaskHandle, TaskRuntimeBridgeOptions } from "./taskRuntimeBridge";

interface TaskRecoveryPorts {
  options: TaskRuntimeBridgeOptions;
  worktreeDir: string;
  git: GitAdapter;
  live: Map<string, LiveTask>;
  log: NonNullable<TaskRuntimeBridgeOptions["log"]>;
  emit(taskId: string, event: TaskEvent): void;
  release(taskId: string, destroy: boolean): Promise<void>;
}

function verify(condition: unknown): asserts condition {
  if (!condition) throw new Error("Task recovery identity mismatch");
}

/** 已存在的每段都必须为目录。仅工作树可缺失后缀，保留该后缀再与登记身份比对。 */
async function physical(value: string, allowMissing = false) {
  verify(typeof value === "string" && path.isAbsolute(value) && !value.includes("\0") && !isGitInternal(value));
  verify(!value.split(/[\\/]/).some((part) => part === ".." || part === "."));
  const full = path.resolve(value);
  let directory = path.parse(full).root;
  const parts = full.slice(directory.length).split(path.sep).filter(Boolean);
  for (const [index, part] of parts.entries()) {
    const next = path.join(directory, part);
    try {
      const info = await fs.lstat(next);
      verify(info.isDirectory() && !info.isSymbolicLink());
    } catch (error) {
      if (!allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return path.join(await fs.realpath(directory), ...parts.slice(index));
    }
    directory = next;
  }
  return fs.realpath(directory);
}

async function sameProject(a: string, b: string) {
  verify(!path.relative(await physical(a), await physical(b)));
}

async function readState(repository: TaskRepository, taskId: string) {
  const events = await repository.list();
  const state = reduceTask(events);
  const first = events[0];
  verify(first?.type === "taskCreated" && state.taskId === taskId);
  const main = state.routes.get(first.routeId);
  verify(main && main.parentRouteId === null && main.checkpointId === first.baselineCheckpointId &&
    main.workspaceRoot === first.workspaceRoot && main.baseCommit === first.baseCommit);
  verify(state.routes.size === 1 + events.filter((event) => event.type === "routeAttached").length);
  for (const route of state.routes.values()) {
    if (route !== main) verify(route.parentRouteId && state.routes.has(route.parentRouteId));
  }
  const head = await repository.readTaskHead();
  // 任务头可能尚未跟上日志的最新活动路由，但不可改变任务、会话和起点的归属。
  if (head) {
    verify(head.schemaVersion === 1 && head.taskId === taskId && head.sessionId === state.sessionId && head.mode === state.mode &&
      head.workspaceKind === state.workspaceKind);
    if (head.workspaceRoot !== state.workspaceRoot) {
      verify(!path.relative(await physical(head.workspaceRoot, true), await physical(state.workspaceRoot, true)));
    }
  }
  return { state, main, head };
}

async function checkpointFor(repository: TaskRepository, state: TaskState, route: Route) {
  const checkpoint = await repository.readCheckpoint(route.checkpointId);
  if (!checkpoint) throw new Error(`checkpoint not found: ${route.checkpointId}`);
  verify(checkpoint.checkpointId === route.checkpointId && Array.isArray(checkpoint.files));
  if (checkpoint.taskId !== undefined && checkpoint.taskId !== "") verify(checkpoint.taskId === state.taskId);
  // 分叉使用源路由的检查点，可能来自祖先，但不得借用兄弟路由或其他任务的清单。
  if (checkpoint.routeId !== undefined && checkpoint.routeId !== "") {
    let source: Route | undefined = route;
    while (source && source.routeId !== checkpoint.routeId) {
      source = source.parentRouteId === null ? undefined : state.routes.get(source.parentRouteId);
    }
    verify(source);
  }
  return checkpoint;
}

export async function snapshotRouteRoot(repository: TaskRepository, taskId: string, routeId: string, worktreeDir: string) {
  const { state, main, head } = await readState(repository, taskId);
  verify(head && head.activeRouteId === routeId && state.workspaceKind === "snapshot" && state.mode === "baseline" &&
    state.routes.size === 1 && main.routeId === routeId && !main.baseCommit);
  verify(!await repository.storage.storage.fileExists("baseline.json"));
  await checkpointFor(repository, state, main);
  const relative = path.relative(await physical(worktreeDir, true), await physical(main.workspaceRoot));
  verify(relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative));
  return main.workspaceRoot;
}

/** 先验证整组来源再做任何恢复或删除。工作树位置由任务与路由复算，不从任意记录直接取值。 */
export async function recoveryPlan(repository: TaskRepository, taskId: string, worktreeDir: string) {
  const { state, main } = await readState(repository, taskId);
  verify(state.workspaceKind === "git");
  const baseline = JSON.parse(await repository.storage.storage.readTextFile("baseline.json")) as GitBaseline;
  verify(baseline && Array.isArray(baseline.entries) && path.isAbsolute(baseline.root));
  await physical(baseline.root);
  const userWorkspaceRoot = await resolveProjectRoot(baseline.root, baseline.projectPath);
  const routes = [];
  for (const route of state.routes.values()) {
    const checkpoint = await checkpointFor(repository, state, route);
    let lease: WorktreeLease | undefined;
    if (route !== main || state.mode === "isolated") {
      verify(route.baseCommit?.trim() && route.baseCommit === baseline.headCommit);
      const base = await physical(worktreeDir, true);
      const workspaceRoot = await physical(route.workspaceRoot, true);
      const expected = recordedWorktreePath(base, taskId, { ...route, workspaceRoot }, baseline.projectPath);
      const target = await checkedWorktreePath(worktreeDir, path.resolve(worktreeDir, path.relative(base, expected)));
      lease = { leaseId: `recovered:${taskId}:${route.routeId}`, repoRoot: baseline.root, path: target, baseCommit: route.baseCommit };
    } else {
      await sameProject(userWorkspaceRoot, route.workspaceRoot);
    }
    routes.push({ route, checkpoint, lease });
  }
  return { state, main, baseline, userWorkspaceRoot, routes };
}

/** 同一任务只恢复一次。先登记退出屏障，等待之前在途的创建、分叉和恢复完成，再串行释放或删除。 */
export function createTaskRecovery({ options, worktreeDir, git, live, log, emit, release }: TaskRecoveryPorts) {
  const pending = new Map<string, Promise<TaskState>>();
  const running = new Map<string, Set<Promise<unknown>>>();
  const releasing = new Map<string, { destroy: boolean; done: Promise<void> }>();
  let closing = false;
  let disposal: Promise<void> | undefined;
  const retiring = (taskId: string) => closing || releasing.has(taskId);

  async function resume(taskId: string): Promise<TaskState> {
    const existing = live.get(taskId);
    if (existing) return (await readState(existing.repository, taskId)).state;
    const repository = await openTaskRepository(options.taskStorageDir, taskId);
    const plan = await recoveryPlan(repository, taskId, worktreeDir);
    const { state, main, baseline, userWorkspaceRoot } = plan;
    const journalReport = await repository.recoverApplyJournals();
    if (journalReport.rolledBack.length > 0) {
      log("warn", "task interrupted apply rolled back", {
        taskId, transactionIds: journalReport.completed, paths: journalReport.rolledBack,
      });
    }
    const locks = options.locks ?? {
      task: createTaskMutationLock(repository.storage.locksStorage),
      workspace: createWorkspaceWriteLock(repository.storage.locksStorage),
    };
    const routes = new Map<string, LiveRoute>();
    const leases: WorktreeLease[] = [];
    let installed = false;
    try {
      for (const { route, checkpoint, lease: expected } of plan.routes) {
        let lease: WorktreeLease | undefined;
        if (expected) {
          lease = await git.recoverWorktree({
            preserveExisting: true,
            root: baseline.root,
            path: expected.path,
            baseCommit: expected.baseCommit,
            baseline,
            checkpointFiles: checkpoint.files.map((file) => ({ path: file.path, hash: file.hash })),
            readContent: (hash) => repository.objects.get(hash),
          });
          leases.push(lease);
          verify(lease.baseCommit === expected.baseCommit);
          await sameProject(lease.repoRoot, baseline.root);
          await sameProject(lease.path, expected.path);
          await sameProject(await resolveProjectRoot(lease.path, baseline.projectPath), route.workspaceRoot);
        }
        if (retiring(taskId)) return state;
        const port = new LiveTaskPort({
          taskId, workspaceRoot: route.workspaceRoot, repository, locks,
          onAppend: (event) => emit(taskId, event), log,
        });
        const watcher = createWorkspaceWatcher(route.workspaceRoot, { onEvent: port.sink, ignore: isGitInternal });
        const handle: TaskHandle = Object.freeze({
          taskId, sessionId: state.sessionId, routeId: route.routeId, mode: state.mode,
          workspaceKind: state.workspaceKind, workspaceRoot: route.workspaceRoot, userWorkspaceRoot,
          baselineCheckpointId: main.checkpointId, port,
        });
        routes.set(route.routeId, { handle, port, watcher, lease });
        await watcher.start();
        if (retiring(taskId)) return state;
      }
      const handle = routes.get(state.activeRouteId)?.handle;
      verify(handle);
      live.set(taskId, {
        handle, repository, baseline, taskLock: locks.task, workspaceLock: locks.workspace,
        workspaceRoot: userWorkspaceRoot, routes,
      });
      installed = true;
      return state;
    } finally {
      if (!installed) {
        for (const route of routes.values()) {
          route.port.markReleased();
          await route.watcher.stop().catch(() => undefined);
        }
        for (const lease of leases.reverse()) await git.closeLease(lease).catch(() => undefined);
      }
    }
  }

  function track<T>(taskId: string, run: () => Promise<T>): Promise<T> {
    if (retiring(taskId)) return Promise.reject(new Error("Task bridge is closing"));
    if (!live.has(taskId) && running.has(taskId)) return Promise.reject(new Error("Task startup in progress"));
    let group = running.get(taskId);
    if (!group) running.set(taskId, group = new Set());
    const work = Promise.resolve().then(run).finally(() => {
      group.delete(work);
      if (!group.size) running.delete(taskId);
    });
    group.add(work);
    return work;
  }

  function stop(taskId: string, destroy: boolean): Promise<void> {
    const previous = releasing.get(taskId);
    if (previous && (!destroy || previous.destroy)) return previous.done;
    const waits = [...(running.get(taskId) ?? [])];
    if (previous) waits.push(previous.done);
    const done = Promise.allSettled(waits).then(() => release(taskId, destroy)).finally(() => {
      if (releasing.get(taskId)?.done === done) releasing.delete(taskId);
    });
    releasing.set(taskId, { destroy, done });
    for (const route of live.get(taskId)?.routes.values() ?? []) route.port.markReleased();
    return done;
  }

  return {
    retiring, track, stop,
    recover(taskId: string): Promise<TaskState> {
      if (retiring(taskId)) return Promise.reject(new Error("Task bridge is closing"));
      const current = pending.get(taskId);
      if (current) return current;
      const work = track(taskId, () => resume(taskId)).finally(() => { pending.delete(taskId); });
      pending.set(taskId, work);
      return work;
    },
    close(): Promise<void> {
      closing = true;
      return disposal ??= (async () => {
        for (const id of new Set([...live.keys(), ...running.keys()])) stop(id, false);
        while (releasing.size) await Promise.allSettled([...releasing.values()].map((entry) => entry.done));
      })().finally(() => { disposal = undefined; });
    },
  };
}
