import path from "node:path";
import { TaskCommandError } from "./command-ports";
import type { TaskCommandDeps } from "./command-types";
import { isTaskRelativePath } from "./command-types";
import { recordedWorktreePath } from "./command-worktree";
import type { Route } from "./model";
import type { TaskState } from "./reducer";

interface Target {
  root: string;
  projectPath?: string;
  workspaceKey: string;
}

export function isIsolatedRoute(state: TaskState, route: Route): boolean {
  // 普通仓库任务的分叉也有独立工作树，只有原主路由是在原地修改。
  return state.workspaceKind === "git" && (state.mode === "isolated" || route.parentRouteId !== null);
}

function invalid(): never {
  throw new TaskCommandError("invalid-request", "Cannot verify the project and worktree directories");
}

async function projectTarget(deps: TaskCommandDeps, root: string, projectPath?: string): Promise<Target> {
  const canonical = await deps.workspace.canonicalKey(root);
  if (projectPath === undefined) return { root, workspaceKey: canonical };
  if (!isTaskRelativePath(projectPath)) invalid();
  const workspaceKey = await deps.workspace.canonicalKey(path.join(root, projectPath));
  if (path.relative(path.join(canonical, projectPath), workspaceKey) !== "") invalid();
  return { root, projectPath, workspaceKey };
}

/** 锁定实际项目根。文件操作和恢复日志保留登记根及其下的相对项目路径。 */
export async function resolveApplyTarget(
  deps: TaskCommandDeps, taskId: string, state: TaskState, route: Route, operation: "apply" | "restore",
): Promise<Target> {
  if (state.workspaceKind !== "git") return projectTarget(deps, route.workspaceRoot);
  const raw = await deps.store.readArtifact(taskId, "baseline.json");
  if (!raw) invalid();
  const baseline = JSON.parse(raw) as { root: string; projectPath?: string };
  if (!baseline || typeof baseline.root !== "string" || !baseline.root) invalid();
  const { root, projectPath } = baseline;
  const main = [...state.routes.values()].find((entry) => entry.parentRouteId === null);
  if (!main) invalid();
  const original = await projectTarget(deps, root, projectPath);
  if (state.mode === "baseline") {
    // 旧的子项目记录可能缺少前缀。禁止把分叉的项目相对路径误写到上级仓库。
    if (await deps.workspace.canonicalKey(main.workspaceRoot) !== original.workspaceKey) invalid();
    if (route.parentRouteId === null) return original;
  }
  if (!deps.worktreeDir) {
    if (projectPath !== undefined) invalid();
    return operation === "restore" ? projectTarget(deps, route.workspaceRoot) : original;
  }
  const worktree = recordedWorktreePath(deps.worktreeDir, taskId, route, projectPath);
  // 分叉有多层受管父目录。日志必须从受管目录算起，防止中间任意一段被换成链接。
  const project = projectPath === undefined ? worktree : path.join(worktree, projectPath);
  const relative = path.relative(deps.worktreeDir, project).split(path.sep).join("/");
  const source = await projectTarget(deps, deps.worktreeDir, relative);
  return operation === "restore" ? source : original;
}
