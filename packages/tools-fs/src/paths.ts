import fs from "node:fs";
import path from "node:path";
import { resolveWorkspaceTarget, type WorkspaceTarget } from "@innocenceharness/harness-permissions";

export const PATH_DESCRIPTION =
  "Prefer a workspace-relative path. A native absolute path inside the workspace is also accepted. " +
  "Do not use shell-specific drive mappings such as /c/ or /mnt/c/.";

export function workspaceTarget(root: string, target: string): WorkspaceTarget {
  // 规则路径统一使用正斜杠，不能将文件名中的反斜杠重解释成不同的目标。
  const selected = path.sep === "/" && target.includes("\\") ? undefined : resolveWorkspaceTarget(root, target);
  if (!selected) throw new Error(`路径越出工作区：${target}`);
  return selected;
}

/**
 * Resolves a user/model-supplied path against the workspace root and refuses
 * anything that escapes it (../ traversal, absolute paths outside).
 */
export function resolveWithin(root: string, target: string): string {
  const selected = workspaceTarget(root, target);
  // 归档等只持有绝对路径的调用方无法在写入时复核链接，遇到重定向保守拒绝。
  let current = path.resolve(root);
  for (const part of [".", ...selected.relative.split("/")]) {
    current = path.join(current, part);
    const info = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!info) break;
    if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1))) {
      throw new Error("路径越出工作区或包含不安全链接");
    }
  }
  return selected.absolute;
}

/** Reads required string arg, throws a tool-friendly error when missing. */
export function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || v.length === 0) {
    throw new Error(`缺少必填参数 ${key}（字符串）`);
  }
  return v;
}

/**
 * Canonical workspace-relative POSIX path for permission resources and
 * persisted args. Rejects escapes the same way resolveWithin does.
 */
export function workspaceScope(root: string, target: string): string {
  return workspaceTarget(root, target).relative;
}

/** Directories skipped while walking the workspace. */
export const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".vite",
  "out",
  "dist",
  "build",
  ".innocence",
]);

/** Recursively lists workspace-relative file paths (bounded). */
export function walkFiles(root: string, dir: string, out: string[], limit: number): void {
  if (out.length >= limit) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= limit) return;
    if (IGNORED_DIRS.has(entry.name) || entry.name.includes("\\")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(root, full, out, limit);
    } else if (entry.isFile()) {
      out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  }
}
