
import path from "node:path";
import { taskWorktreePath } from "@innocenceharness/task-core";
import { projectRootForRules } from "../sessionScratch";
import type { TaskHandle } from "../taskRuntimeBridge";

/** 本机临时目录可能由系统返回扩展盘符路径。只接受与普通路径逐段等价的形式。 */
export function instructionPath(input: string) {
  if (process.platform !== "win32" || !/^\\\\\?\\[A-Za-z]:\\/.test(input)) return input;
  const local = input.slice(4);
  if (local.slice(3).split("\\").some(part => /[. ]$|[:*?"<>|/]/.test(part))) return input;
  return path.toNamespacedPath(path.normalize(local)) === input ? local : input;
}

export function instructionScope(root: string, task: TaskHandle | undefined, storage: () => string) {
  if (!projectRootForRules(root)) return { startOnly: true };
  let worktreeRoot: string | undefined;
  if (task?.workspaceKind === "git") {
    const area = instructionPath(storage());
    const locations = [taskWorktreePath(area, task.taskId, task.routeId)];
    if (task.mode === "isolated") locations.push(taskWorktreePath(area, task.taskId));
    worktreeRoot = locations.find(base => {
      const rel = path.relative(base, root);
      return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
    });
    if (!worktreeRoot && task.mode === "isolated") return { startOnly: true };
  }
  // 在项目中创建的独立工作树可以再次打开其子目录。最近的隔离目录是硬边界。
  for (let dir = root; path.dirname(dir) !== dir; dir = path.dirname(dir)) {
    if (dir === worktreeRoot) break;
    const parent = path.dirname(dir);
    if (path.basename(parent).toLowerCase() === "worktrees" &&
        path.basename(path.dirname(parent)).toLowerCase() === ".innocence") {
      worktreeRoot = dir;
      break;
    }
  }
  return { worktreeRoot, startOnly: false };
}
