import fs from "node:fs/promises";
import path from "node:path";
import { isSafeRelativePath } from "@innocenceharness/secure-storage-node";

/** 任意层级的仓库元数据均不属于任务内容，含大小写、尾点尾空格和数据流别名。 */
export function isGitMetadata(relativePath: string): boolean {
  return /(?:^|[\\/])\.git[ .]*(?:[\\/:]|$)/i.test(relativePath);
}

export function assertWritableGitPath(relativePath: string): void {
  if (typeof relativePath !== "string" || !isSafeRelativePath(relativePath) || relativePath.includes(":") ||
      isGitMetadata(relativePath)) {
    throw new Error(`task-git: unsafe relative path: ${JSON.stringify(relativePath)}`);
  }
}

/** 逐段检查已有目录，拒绝符号链接与联接点。只有新工作树可创建缺失的项目目录。 */
async function directory(
  root: string, relativePath: string | undefined, mode: "existing" | "create" | "allow-missing",
): Promise<string> {
  if (relativePath !== undefined) assertWritableGitPath(relativePath);
  const parts = relativePath?.split("/") ?? [];
  let resolved = path.resolve(root);
  for (let index = -1; index < parts.length; index++) {
    if (index >= 0) resolved = path.join(resolved, parts[index]!);
    let entry;
    try {
      entry = await fs.lstat(resolved);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (mode === "allow-missing") return path.resolve(root, ...parts);
      if (mode !== "create" || index === -1) throw error;
      await fs.mkdir(resolved);
      entry = await fs.lstat(resolved);
    }
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("task-git: unsafe project directory");
  }
  return resolved;
}

/** 未声明 projectPath 的旧记录始终对应仓库根。 */
export function resolveProjectRoot(root: string, projectPath?: string): Promise<string> {
  return directory(root, projectPath, "existing");
}

export function prepareWorktreeProject(root: string, projectPath?: string): Promise<string> {
  return directory(root, projectPath, "create");
}

/** 初次创建及工作树丢失时允许缺失路径，但禁止经过其他工作树或受管目录中的链接。 */
export function checkedWorktreePath(worktreeDir: string, target: string): Promise<string> {
  const relative = path.relative(worktreeDir, target).split(path.sep).join("/");
  return directory(worktreeDir, relative, "allow-missing");
}

/** 使用规范化路径兼容目录别名，但不能将从链接进入的项目改解释为其目标。 */
export async function captureProjectPath(repository: string, workspace: string): Promise<string | undefined> {
  const repo = await fs.realpath(repository);
  const project = await fs.realpath(workspace);
  let cursor = path.resolve(workspace);
  while (true) {
    if (!(await fs.lstat(cursor)).isDirectory()) throw new Error("task-git: unsafe project directory");
    if (path.relative(repo, await fs.realpath(cursor)) === "") break;
    const parent = path.dirname(cursor);
    if (cursor === parent) throw new Error("task-git: project outside repository");
    cursor = parent;
  }
  const relative = path.relative(repo, project).split(path.sep).join("/");
  if (!relative) return undefined;
  assertWritableGitPath(relative);
  return relative;
}
