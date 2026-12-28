/**
 * Baseline capture and overlay.
 *
 * captureBaseline() records the user's uncommitted work (staged, dirty,
 * untracked — renames, modes, binaries included) WITHOUT touching the Git
 * index: state comes from allowed probes plus direct file reads, hashes are
 * sha256-of-bytes (the same vocabulary as the task-workspace CAS/scanner,
 * computed locally with node:crypto so the algorithm cannot drift).
 *
 * overlayBaseline() replays those entries into a worktree with plain
 * file-level byte copies — no git index operations at all, so overlaid
 * staged/untracked files simply appear as worktree changes there. Source
 * bytes are read at overlay time ("current bytes win"), and a source file
 * that has disappeared since capture removes the worktree copy.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
// Reused (not redefined) so the whole workspace agrees on one containment policy.
import { checkedFilePath } from "@innocenceharness/secure-storage-node";
import type { GitRunner } from "./git-process.ts";
import { detectGit, readGitStatus, type PorcelainChangeEntry } from "./status.ts";
import {
  assertWritableGitPath, captureProjectPath, isGitMetadata, prepareWorktreeProject, resolveProjectRoot,
} from "./project-path.ts";
export { assertWritableGitPath, checkedWorktreePath, resolveProjectRoot } from "./project-path.ts";

/** sha256 hex of raw bytes — identical to task-workspace's CAS object keys. */
export function sha256(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export interface GitBaselineEntry {
  /** Repository-relative, "/"-separated. */
  path: string;
  /** Rename source path from porcelain v2; null otherwise. */
  origPath: string | null;
  /** Raw porcelain v2 XY codes ("??" for untracked). */
  xy: string;
  /** The index (staged) side changed relative to HEAD. */
  staged: boolean;
  /** The worktree side changed relative to the index. */
  dirty: boolean;
  /** Not tracked by Git at all. */
  untracked: boolean;
  /** sha256 of the current on-disk bytes; null when absent from the worktree. */
  hash: string | null;
  /** lstat mode & 0o7777 of the on-disk file; null when absent. */
  mode: number | null;
  /** Git index mode (e.g. 0o100644); null for untracked entries. */
  indexMode: number | null;
}

export interface GitBaseline {
  /** Canonical repository toplevel the baseline was captured from. */
  root: string;
  /** 任务项目相对仓库根的路径。未声明时沿用旧版仓库根。 */
  projectPath?: string;
  headCommit: string | null;
  branch: string | null;
  /** Every uncommitted change entry, sorted by path. */
  entries: GitBaselineEntry[];
}

function inProject(relativePath: string, projectPath?: string): boolean {
  return projectPath === undefined || relativePath.startsWith(`${projectPath}/`);
}

async function readEntryState(root: string, relativePath: string): Promise<{ hash: string | null; mode: number | null }> {
  assertWritableGitPath(relativePath);
  const absolute = await checkedFilePath(root, relativePath);
  try {
    const [bytes, lstat] = await Promise.all([fs.readFile(absolute), fs.lstat(absolute)]);
    return { hash: sha256(new Uint8Array(bytes)), mode: lstat.mode & 0o7777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { hash: null, mode: null };
    }
    throw error;
  }
}

/** Expands a porcelain-untracked directory into its file paths. */
async function expandUntrackedDir(root: string, dirRelative: string): Promise<string[]> {
  const files: string[] = [];

  async function walk(relativeDir: string): Promise<void> {
    const entries = await fs.readdir(await resolveProjectRoot(root, relativeDir), { withFileTypes: true });
    for (const entry of entries) {
      if (isGitMetadata(entry.name)) {
        continue; // never touch nested repository metadata
      }
      const relativePath = relativeDir === "" ? entry.name : `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(relativePath);
      } else if (entry.isFile()) {
        files.push(relativePath);
      }
    }
  }

  await walk(dirRelative.replace(/\/+$/, ""));
  return files.sort();
}

function untrackedEntry(relativePath: string, state: { hash: string | null; mode: number | null }): GitBaselineEntry {
  return {
    path: relativePath,
    origPath: null,
    xy: "??",
    staged: false,
    dirty: false,
    untracked: true,
    hash: state.hash,
    mode: state.mode,
    indexMode: null,
  };
}

function trackedEntry(entry: PorcelainChangeEntry, state: { hash: string | null; mode: number | null }): GitBaselineEntry {
  const x = entry.xy.charAt(0);
  const y = entry.xy.charAt(1);
  return {
    path: entry.path,
    origPath: entry.origPath,
    xy: entry.xy,
    staged: x !== "." && x !== "?",
    dirty: y !== "." && y !== "?",
    untracked: false,
    hash: state.hash,
    mode: state.mode,
    indexMode: entry.indexMode,
  };
}

/**
 * Captures the uncommitted baseline of a Git workspace. Uses only allowed
 * probes plus direct file reads; the index, worktree files and porcelain
 * output are byte-identical afterwards.
 */
export async function captureBaseline(git: GitRunner, root: string): Promise<GitBaseline> {
  const info = await detectGit(git, root);
  const projectPath = await captureProjectPath(info.root, root);
  const status = await readGitStatus(git, info.root);
  const entries: GitBaselineEntry[] = [];
  const movedFrom = new Set<string>();

  for (const entry of status.entries) {
    // 重命名可能跨项目边界，源路径的删除和目标路径的新增分别判定归属。
    const origPath = entry.origPath && !isGitMetadata(entry.origPath) && inProject(entry.origPath, projectPath)
      ? entry.origPath : null;
    if (origPath && entry.xy.includes("R")) movedFrom.add(origPath);
    if (isGitMetadata(entry.path)) continue;
    // 未跟踪目录可能折叠到项目的上级，只在项目本身递归。
    const ancestor = entry.kind === "untracked" && entry.path.endsWith("/") &&
      projectPath !== undefined && `${projectPath}/`.startsWith(entry.path);
    if (!ancestor && !inProject(entry.path, projectPath)) continue;
    if (entry.kind === "untracked") {
      if (entry.path.endsWith("/")) {
        // porcelain collapses untracked directories; capture the files
        for (const filePath of await expandUntrackedDir(info.root, ancestor ? projectPath! : entry.path)) {
          entries.push(untrackedEntry(filePath, await readEntryState(info.root, filePath)));
        }
      } else {
        entries.push(untrackedEntry(entry.path, await readEntryState(info.root, entry.path)));
      }
      continue;
    }
    entries.push(trackedEntry({ ...entry, origPath }, await readEntryState(info.root, entry.path)));
  }
  // 原位置若已创建新文件，优先保留状态清单中该文件的实际记录。
  for (const entry of entries) movedFrom.delete(entry.path);
  for (const from of movedFrom) {
    entries.push({
      ...untrackedEntry(from, await readEntryState(info.root, from)),
      xy: "D.", staged: true, untracked: false,
    });
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { root: info.root, ...(projectPath && { projectPath }), headCommit: info.headCommit, branch: info.branch, entries };
}

const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Renames temp -> target, retrying briefly on transient Windows file locks
 * (scanner/indexer or a handle not yet released after close) before giving up.
 */
async function renameWithRetry(temp: string, target: string, checkTarget?: () => Promise<void>): Promise<void> {
  let delay = 25;
  for (let attempt = 0; ; attempt++) {
    // 等待占用解除期间，工作区文件可能又被编辑。
    if (attempt > 0 && checkTarget) await checkTarget();
    try {
      await fs.rename(temp, target);
      return;
    } catch (error) {
      if (attempt >= 8 || !TRANSIENT_RENAME_CODES.has((error as NodeJS.ErrnoException).code ?? "")) {
        throw error;
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 400); // 25..400ms backoff, ~2s total window
    }
  }
}

/**
 * Atomic file write inside a root: temp file in the same directory, fsync,
 * rename. A read-only bit on an EXISTING target is cleared first — Windows
 * refuses to rename over READONLY files (EPERM), which would otherwise break
 * re-overlay, recovery replay and baseline restore for that file class. The
 * final mode is applied (best-effort) after the rename.
 */
export async function writeGitFile(
  root: string,
  relativePath: string,
  content: Uint8Array,
  mode: number | null,
  checkTarget?: () => Promise<void>,
): Promise<void> {
  assertWritableGitPath(relativePath);
  const target = await checkedFilePath(root, relativePath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await checkedFilePath(root, relativePath);
  const temp = `${target}.${randomUUID().slice(0, 8)}.tmp`;
  const handle = await fs.open(temp, "wx");
  let readOnly: import("node:fs").Stats | undefined;
  try {
    try {
      await handle.writeFile(content);
      await handle.sync();
    } finally {
      await handle.close();
    }
    // 先落稳临时文件，尽量缩短核对原件与原子替换之间的间隔。
    if (checkTarget) await checkTarget();
    if (process.platform === "win32" && (!checkTarget || (mode !== null && !(mode & 0o200)))) {
      const original = await fs.lstat(target).catch(() => undefined);
      if (original?.isFile() && !(original.mode & 0o200)) {
        await fs.chmod(target, (original.mode & 0o7777) | 0o200);
        readOnly = original;
      }
    }
    await renameWithRetry(temp, target, checkTarget);
  } catch (error) {
    if (readOnly) {
      // 替换失败只能恢复原件属性，不能把用户后来替换的文件设为只读。
      const current = await fs.lstat(target).catch(() => undefined);
      if (current?.isFile() && current.dev === readOnly.dev && current.ino === readOnly.ino) {
        await fs.chmod(target, readOnly.mode & 0o7777).catch(() => undefined);
      }
    }
    await fs.rm(temp, { force: true });
    throw error;
  }
  if (mode !== null) {
    await fs.chmod(target, mode).catch(() => undefined); // best-effort on exotic filesystems
  }
}

/**
 * Copies the baseline's current bytes into a worktree (file-level, no git
 * index operations). Entries whose source file has since disappeared remove
 * the worktree copy; files land as worktree modifications or untracked files.
 */
export async function overlayBaselineAt(worktreeRoot: string, baseline: GitBaseline): Promise<void> {
  await resolveProjectRoot(baseline.root, baseline.projectPath);
  await prepareWorktreeProject(worktreeRoot, baseline.projectPath);
  for (const entry of baseline.entries) {
    assertWritableGitPath(entry.path);
    if (!inProject(entry.path, baseline.projectPath)) throw new Error("task-git: baseline outside project");
    const source = await checkedFilePath(baseline.root, entry.path);
    let content: Uint8Array | null = null;
    let mode: number | null = null;
    try {
      const [bytes, lstat] = await Promise.all([fs.readFile(source), fs.lstat(source)]);
      content = new Uint8Array(bytes);
      mode = lstat.mode & 0o7777;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    if (content === null) {
      await fs.rm(await checkedFilePath(worktreeRoot, entry.path), { force: true });
      continue;
    }
    await writeGitFile(worktreeRoot, entry.path, content, mode);
  }
}
