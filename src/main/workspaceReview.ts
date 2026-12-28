// 审查、统计和暂存都以用户打开的工作区为边界，所有查询禁止刷新索引。
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { promisify } from "node:util";
import { checkedFilePath, isSafeRelativePath } from "@innocenceharness/secure-storage-node";
import type { ReviewFileDiffResult, ReviewFileEntry, ReviewScope } from "../shared/ipc";
import { countPorcelain } from "./workspaceCommit";

const execFileAsync = promisify(execFile);
const MAX_PATCH_CHARS = 400_000;
const MAX_UNTRACKED_BYTES = 256_000;

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [
    "--no-optional-locks", "--literal-pathspecs", "-c", "core.quotepath=false", "-C", root, ...args,
  ], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

const diffOptions = ["diff", "--no-ext-diff", "--no-textconv", "--relative", "--find-renames"];

/** -z 保留原始文件名。重命名的计数后是空路径，再跟独立的旧、新路径。 */
async function trackedChanges(root: string, revision: string[]): Promise<ReviewFileEntry[]> {
  const output = await git(root, [...diffOptions, ...revision, "--numstat", "-z", "--", "."]);
  const fields = output.split("\0");
  const files: ReviewFileEntry[] = [];
  for (let i = 0; i < fields.length - 1; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(fields[i]!);
    if (!match) throw new Error("Invalid change record");
    const previousPath = match[3] === "" ? fields[++i] : undefined;
    const path = previousPath === undefined ? match[3] : fields[++i];
    if (!path) throw new Error("Missing change path");
    files.push({
      path,
      additions: Number(match[1]) || 0,
      deletions: Number(match[2]) || 0,
      ...(previousPath && { previousPath }),
    });
  }
  return files;
}

async function untrackedPaths(root: string, path = "."): Promise<string[]> {
  const output = await git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", path]);
  return output.split("\0").filter(Boolean);
}

async function readUntracked(file: string): Promise<string | null> {
  const handle = await fs.open(file, "r");
  try {
    const bytes = await buffer(handle.createReadStream({ start: 0, end: MAX_UNTRACKED_BYTES - 1, autoClose: false }));
    return bytes.includes(0) ? null : bytes.toString("utf8");
  } finally {
    await handle.close();
  }
}

async function withMetadata(root: string, file: ReviewFileEntry): Promise<ReviewFileEntry> {
  try {
    const absolute = await checkedFilePath(root, file.path);
    const stat = await fs.stat(absolute);
    if (file.untracked) {
      const text = await readUntracked(absolute);
      const additions = text ? text.split("\n").length - (text.endsWith("\n") ? 1 : 0) : 0;
      return { ...file, additions, mtime: stat.mtimeMs };
    }
    return { ...file, mtime: stat.mtimeMs };
  } catch {
    // 已删除、链接或暂不可读的文件仍属于审查清单。
    return file;
  }
}

export async function workspaceReviewFiles(
  root: string,
  scope: ReviewScope,
): Promise<{ files: ReviewFileEntry[] } | null> {
  try {
    const files = await trackedChanges(root, scope === "staged" ? ["--cached"] : []);
    if (scope === "unstaged") {
      for (const path of await untrackedPaths(root)) files.push({ path, additions: 0, deletions: 0, untracked: true });
    }
    // 新目录可能包含数千个文件，限制同时打开的句柄。
    const results: ReviewFileEntry[] = [];
    for (let i = 0; i < files.length; i += 8) {
      results.push(...await Promise.all(files.slice(i, i + 8).map((file) => withMetadata(root, file))));
    }
    return { files: results };
  } catch {
    return null;
  }
}

export async function workspaceReviewFileDiff(
  root: string,
  scope: ReviewScope,
  relPath: string,
): Promise<ReviewFileDiffResult> {
  if (!isSafeRelativePath(relPath) || relPath.split("/").some((part) => part.toLowerCase() === ".git")) return null;
  try {
    const revision = scope === "staged" ? ["--cached"] : [];
    // 删除记录只存在于差异里。重命名必须同时限定两端，不能按新路径展示全文件新增。
    const file = (await trackedChanges(root, revision)).find((entry) => entry.path === relPath);
    if (file) {
      const paths = file.previousPath ? [file.previousPath, file.path] : [file.path];
      const patch = await git(root, [...diffOptions, ...revision, "--src-prefix=a/", "--dst-prefix=b/", "--", ...paths]);
      return patch ? { kind: "patch", patch: patch.slice(0, MAX_PATCH_CHARS) } : null;
    }
    if (scope !== "unstaged" || !(await untrackedPaths(root, relPath)).includes(relPath)) return null;
    const text = await readUntracked(await checkedFilePath(root, relPath));
    return text === null ? null : { kind: "untracked", text };
  } catch {
    return null;
  }
}

/** 同一路径同时有已暂存和未暂存修改时，项目计数只算一次。 */
export async function workspaceGitChangesStat(root: string) {
  try {
    const status = await git(root, ["status", "--porcelain", "--untracked-files=all", "--find-renames", "--", "."]);
    const counts = countPorcelain(status);
    // 空仓没有 HEAD，仍然可以统计已暂存变更。
    const files = await trackedChanges(root, ["HEAD"]).catch(() => trackedChanges(root, ["--cached"]));
    return {
      changedFiles: counts.changed,
      additions: files.reduce((sum, entry) => sum + entry.additions, 0),
      deletions: files.reduce((sum, entry) => sum + entry.deletions, 0),
      stagedFiles: counts.staged,
      unstagedFiles: counts.unstaged,
    };
  } catch {
    return null;
  }
}
