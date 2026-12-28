/**
 * Shared query/mutation helpers of the TaskCommandService (split out of
 * command-service.ts): event-log access, route resolution, expectedVersion
 * CAS, durable appends, checkpoint-vs-workspace patches, statused hunks and
 * the fork orchestration wrapper. Pure over the injected ports.
 */
import path from "node:path";
import type { TaskEvent } from "./events";
import { reduceTask, type TaskState } from "./reducer";
import type { FileSnapshotRef, Hunk, Route } from "./model";
import { TaskCommandError, type TaskFilePatch } from "./command-ports";
import { reviewItems } from "./review";
import type { TaskCommandDeps } from "./command-types";
import type { TaskForkCommand } from "./command-ports";
import type { ForkRequest } from "./fork";
import { isGitInternal, isTaskRelativePath, routeSummary, TASK_ID_PATTERN, versionOf } from "./command-types";

export async function eventsOf(deps: TaskCommandDeps, taskId: string): Promise<TaskEvent[]> {
  const events = await deps.store.listEvents(taskId);
  if (events.length === 0) {
    throw new TaskCommandError("task-not-found", `task not found: ${taskId}`);
  }
  return events;
}

export async function stateOf(deps: TaskCommandDeps, taskId: string): Promise<TaskState> {
  return reduceTask(await eventsOf(deps, taskId));
}

export function routeOf(state: TaskState, routeId: string): Route {
  const route = state.routes.get(routeId);
  if (route === undefined) {
    throw new TaskCommandError("route-not-found", `route not found: ${routeId} in task ${state.taskId}`);
  }
  return route;
}

export function assertVersion(expected: string | undefined, events: readonly TaskEvent[]): void {
  if (expected !== undefined && expected !== versionOf(events)) {
    throw new TaskCommandError(
      "version-conflict",
      `task version conflict: expected ${expected}, current ${versionOf(events)}`,
    );
  }
}

export async function appendDurable(
  deps: TaskCommandDeps,
  taskId: string,
  events: readonly TaskEvent[],
): Promise<void> {
  await deps.store.appendEvents(taskId, events);
  for (const event of events) deps.onEvent?.(taskId, event);
}

interface PatchDeps {
  store: Pick<TaskCommandDeps["store"], "readCheckpoint" | "getObject">;
  workspace: Pick<TaskCommandDeps["workspace"], "scan">;
  diff: TaskCommandDeps["diff"];
}

/** 旧布局曾将分叉工作树建在主工作树内。仅排除与其登记位置吻合的子目录。 */
export function routeFileFilter(state: TaskState, route: Route) {
  const nested = new Set<string>();
  if (route.parentRouteId === null && state.mode === "isolated") {
    for (const other of state.routes.values()) {
      if (other.parentRouteId !== null && TASK_ID_PATTERN.test(other.routeId) &&
          path.relative(route.workspaceRoot, other.workspaceRoot) === other.routeId) nested.add(other.routeId);
    }
  }
  return (file: { path: string }) => !isGitInternal(file.path) && !nested.has(file.path.split("/", 1)[0]!);
}

/** 在差异层按路径建表前拒绝重复或无法确定存在性的条目。旧清单中的元数据不参与比较。 */
function checkedFiles(files: FileSnapshotRef[], include: (file: FileSnapshotRef) => boolean): FileSnapshotRef[] {
  if (!Array.isArray(files)) throw new TaskCommandError("invalid-request", "Missing file manifest");
  const paths = new Set<string>();
  return files.filter((file) => {
    if (typeof file?.path !== "string") throw new TaskCommandError("invalid-request", "Missing file path");
    if (!include(file)) return false;
    if (!isTaskRelativePath(file.path) || paths.has(file.path) || typeof file.exists !== "boolean" ||
        (file.exists ? typeof file.hash !== "string" || !file.hash : file.hash !== null)) {
      throw new TaskCommandError("invalid-request", "Invalid or ambiguous file manifest");
    }
    paths.add(file.path);
    return true;
  });
}

/** Checkpoint-vs-workspace patches for one route. */
export async function patchesOf(
  deps: PatchDeps,
  taskId: string,
  state: TaskState,
  route: Route,
): Promise<TaskFilePatch[]> {
  const checkpoint = await deps.store.readCheckpoint(taskId, route.checkpointId);
  if (checkpoint === null) {
    throw new TaskCommandError("invalid-request", `checkpoint not found: ${route.checkpointId}`);
  }
  // 分叉可引用父路由的检查点。历史记录允许省略任务标识或使用空串。
  if (checkpoint.checkpointId !== route.checkpointId ||
      (checkpoint.taskId !== undefined && checkpoint.taskId !== "" && checkpoint.taskId !== taskId)) {
    throw new TaskCommandError("invalid-request", "Checkpoint does not belong to this task");
  }
  const include = routeFileFilter(state, route);
  const before = checkedFiles(checkpoint.files, include);
  const scan = await deps.workspace.scan(route.workspaceRoot);
  const patches = await deps.diff.diff({
    before: {
      files: before,
      readContent: (hash) => deps.store.getObject(taskId, hash),
    },
    after: { root: scan.root, files: checkedFiles(scan.files, include) },
  });
  return patches.map((patch) => {
    // 审查和写回必须指向同一个工作区相对路径，差异端口不能引入越界或保留路径。
    const { path } = patch;
    if (!isTaskRelativePath(path) || !include(patch) || path !== patch.before.path || path !== patch.after.path ||
        patch.hunks.some((hunk) => hunk.path !== path)) {
      throw new TaskCommandError("invalid-request", "unsafe task patch path");
    }
    return { ...patch, hunks: reviewItems(patch) };
  });
}

/** 一次扫描同时给出文件清单和审查状态，避免应用时混用两份工作区内容。 */
export async function reviewedPatches(
  deps: TaskCommandDeps,
  taskId: string,
  state: TaskState,
  route: Route,
  events: readonly TaskEvent[],
): Promise<TaskFilePatch[]> {
  const patches = await patchesOf(deps, taskId, state, route);
  const decisions = deps.attribution.decisions(events);
  const conflictedPaths = new Set(
    decisions.filter((decision) => decision.status === "conflict" || decision.status === "attribution-pending" || decision.status === "candidate")
      .map((decision) => decision.path),
  );
  const accepted = new Set<string>();
  for (const event of events) {
    if (event.type === "hunkReviewed" && event.routeId === route.routeId) {
      // 真正还原后该区块已消失。相同修改再次出现应重新审查。
      if (event.status === "restored") accepted.delete(event.hunkRef);
      else accepted.add(event.hunkRef);
    }
  }
  return patches.map((patch) => ({
    ...patch,
    hunks: patch.hunks.map((hunk) => ({
      ...hunk,
      status: conflictedPaths.has(hunk.path)
        ? ("conflict" as const)
        : accepted.has(hunk.ref) ? "accepted" as const : hunk.status,
    })),
  }));
}

export async function statusedHunks(
  deps: TaskCommandDeps, taskId: string, state: TaskState, route: Route, events: readonly TaskEvent[],
): Promise<Hunk[]> {
  return (await reviewedPatches(deps, taskId, state, route, events)).flatMap((patch) => patch.hunks);
}

export function getOf(state: TaskState): Omit<import("./command-types").TaskGetResult, "unreviewedChanges"> {
  return {
    taskId: state.taskId,
    sessionId: state.sessionId,
    status: state.status,
    activeRouteId: state.activeRouteId,
    mode: state.mode,
    workspaceKind: state.workspaceKind,
    version: state.lastCommittedEventId ?? undefined,
  };
}

export async function withUnreviewed(
  deps: TaskCommandDeps,
  taskId: string,
  state: TaskState,
): Promise<import("./command-types").TaskGetResult> {
  const route = routeOf(state, state.activeRouteId);
  const events = await eventsOf(deps, taskId);
  const hunks = await statusedHunks(deps, taskId, state, route, events);
  return {
    ...getOf(state),
    unreviewedChanges: hunks.filter((hunk) => hunk.status !== "accepted" && hunk.status !== "restored").length,
  };
}

export async function forkWith(
  deps: TaskCommandDeps,
  request: TaskForkCommand,
  resolve: (state: TaskState) => { parentRouteId: string; sourceTurnId: string; checkpointId: string; prompt: string },
  mode: "edit-user" | "retry-assistant",
): Promise<import("./command-types").TaskForkResult> {
  const state = await stateOf(deps, request.taskId);
  if (state.sessionId !== request.sessionId) {
    throw new TaskCommandError("session-scope", "forkRoute session scope");
  }
  const resolved: ForkRequest = resolve(state);
  const result = await deps.fork.createForkedRoute({ taskId: request.taskId, mode, request, resolved, state });
  const nextState = await stateOf(deps, request.taskId);
  return {
    route: { ...routeSummary(nextState, result.route), workspaceRoot: result.route.workspaceRoot },
    prompt: result.prompt,
  };
}
