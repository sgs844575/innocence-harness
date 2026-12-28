import path from "node:path";
import { TaskCommandError } from "./command-ports";
import { isTaskRelativePath, TASK_ID_PATTERN } from "./command-types";
import type { Route } from "./model";

/** 创建、恢复与移除必须定位到同一登记根。主路由不使用路由名作为额外目录。 */
export function taskWorktreePath(worktreeDir: string, taskId: string, forkId?: string): string {
  const parts = forkId === undefined ? [taskId] : [taskId, forkId];
  if (!worktreeDir || parts.some((id) => typeof id !== "string" || !TASK_ID_PATTERN.test(id))) {
    throw new TaskCommandError("invalid-request", "invalid worktree identity");
  }
  // 分叉不能落入主工作树的扫描范围；点开头的目录不会与合法任务 ID 重名。
  return forkId === undefined ? path.resolve(worktreeDir, taskId) : path.resolve(worktreeDir, ".routes", taskId, forkId);
}

/** 路由持有项目根。用基线和任务身份复算，禁止篡改的记录改指其他项目或工作树。 */
export function recordedWorktreePath(
  worktreeDir: string,
  taskId: string,
  route: Pick<Route, "routeId" | "parentRouteId" | "workspaceRoot">,
  projectPath?: string,
): string {
  const leaseRoot = taskWorktreePath(worktreeDir, taskId, route.parentRouteId === null ? undefined : route.routeId);
  if (projectPath !== undefined && !isTaskRelativePath(projectPath)) {
    throw new TaskCommandError("invalid-request", "invalid project path");
  }
  const expected = projectPath === undefined ? leaseRoot : path.join(leaseRoot, projectPath);
  if (path.isAbsolute(route.workspaceRoot)) {
    if (path.relative(expected, route.workspaceRoot) === "") return leaseRoot;
    if (projectPath === undefined && route.parentRouteId !== null) {
      // 旧版分叉登记在主工作树内，没有单独的项目路径。
      const legacy = path.resolve(worktreeDir, taskId, route.routeId);
      if (path.relative(legacy, route.workspaceRoot) === "") return legacy;
    }
  }
  throw new TaskCommandError("invalid-request", "project and worktree roots do not match");
}
