import { execFile } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { checkedFilePath, isSafeRelativePath } from "@innocenceharness/secure-storage-node";
import { isGitInternal } from "@innocenceharness/task-core";
import { TURN_REVIEW_MAX_FILE_BYTES, type TurnReviewIssue } from "@innocenceharness/task-workspace";

const execute = promisify(execFile);
const excluded = new Set([
  ".innocence", ".hg", ".svn", ".vite", ".cache", ".next", ".nuxt", ".venv",
  "node_modules", "vendor", "out", "dist", "build", "coverage", "target", "__pycache__",
  ".ssh", ".gnupg", ".aws", ".kube", ".npmrc", ".netrc", ".pypirc", ".git-credentials",
]);
const sensitive = /(?:^|[._-])(?:env|credentials?|secrets?|passwords?|tokens?|api[-_]?keys?|private[-_]?keys?|id_(?:rsa|dsa|ecdsa|ed25519))(?:[._-]|$)|\.(?:pem|key|p12|pfx|keystore)$/i;

export class CaptureProblem extends Error {
  constructor(readonly issue: TurnReviewIssue) { super(issue); }
}

/** 仅允许同一工作区内可安全表示的普通文件路径。 */
export function capturePath(root: string, target: string): string {
  const relative = path.relative(root, target).split(path.sep).join("/");
  if (!isSafeRelativePath(relative) || relative.includes(":") || isGitInternal(relative) ||
      relative.split("/").some((part) => excluded.has(part.toLowerCase()) || sensitive.test(part) || /[. ]$/.test(part))) {
    throw new CaptureProblem("ignored");
  }
  return relative;
}

/** 每次检查只在本次批次内复用结果。轮末可能出现新仓库，文件也可能属于嵌套仓库。 */
async function nearestRepository(dir: string, markers: Map<string, boolean>): Promise<string | undefined> {
  for (let cursor = dir; ; cursor = path.dirname(cursor)) {
    if (!markers.has(cursor)) {
      try {
        const entry = await fs.lstat(path.join(cursor, ".git"));
        if (!entry.isDirectory() && !entry.isFile()) throw new CaptureProblem("ignored");
        markers.set(cursor, true);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        markers.set(cursor, false);
      }
    }
    if (markers.get(cursor)) return cursor;
    if (path.dirname(cursor) === cursor) return undefined;
  }
}

async function ignoredInRepository(cwd: string, names: string[]): Promise<Set<string>> {
  let pipeFailed = false;
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[key];
  try {
    const command = execute("git", ["-c", "core.fsmonitor=false", "check-ignore", "-z", "--stdin"], { cwd, windowsHide: true, env });
    command.child.stdin?.on("error", () => { pipeFailed = true; });
    command.child.stdin?.end(names.join("\0") + "\0", "utf8");
    const { stdout } = await command;
    const ignored = new Set(stdout.split("\0").filter(Boolean));
    if (!ignored.size || pipeFailed || [...ignored].some((name) => !names.includes(name))) throw new CaptureProblem("unverified");
    return ignored;
  } catch (error) {
    // 仅退出码 1 表明已完成核查且无命中。程序缺失、管道失败等都无法证明可收录。
    if (!pipeFailed && (error as { code?: number }).code === 1) return new Set();
    throw new CaptureProblem("unverified");
  }
}

export async function captureExclusions(root: string, paths: string[]): Promise<Map<string, TurnReviewIssue>> {
  const markers = new Map<string, boolean>();
  const groups = new Map<string, Map<string, string>>();
  const exclusions = new Map<string, TurnReviewIssue>();
  for (const relative of paths) {
    try {
      const target = await checkedFilePath(root, relative).catch(() => { throw new CaptureProblem("ignored"); });
      const repository = await nearestRepository(path.dirname(target), markers);
      if (!repository) continue;
      const names = groups.get(repository) ?? new Map<string, string>();
      names.set(path.relative(repository, target).split(path.sep).join("/"), relative);
      groups.set(repository, names);
    } catch (error) {
      exclusions.set(relative, error instanceof CaptureProblem ? error.issue : "unverified");
    }
  }
  for (const [repository, names] of groups) {
    try {
      const ignored = await ignoredInRepository(repository, [...names.keys()]);
      for (const name of ignored) exclusions.set(names.get(name)!, "ignored");
    } catch {
      for (const relative of names.values()) exclusions.set(relative, "unverified");
    }
  }
  return exclusions;
}

/** 只把已证实的不存在返回为 null；按打开前的文件大小分配，避免读取持续增长的文件。 */
export async function captureBytes(root: string, relative: string): Promise<Buffer | null> {
  const absolute = await checkedFilePath(root, relative).catch(() => { throw new CaptureProblem("ignored"); });
  const original = await fs.lstat(absolute, { bigint: true }).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  });
  if (!original) return null;
  if (!original.isFile() || original.nlink !== 1n) throw new CaptureProblem("ignored");
  if (original.size > BigInt(TURN_REVIEW_MAX_FILE_BYTES)) throw new CaptureProblem("limit");
  const same = (info: typeof original) => info.isFile() && info.dev === original.dev && info.ino === original.ino &&
    info.nlink === 1n && info.size === original.size && info.mtimeNs === original.mtimeNs && info.ctimeNs === original.ctimeNs;
  const handle = await fs.open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!same(await handle.stat({ bigint: true }))) throw new CaptureProblem("changed");
    const bytes = Buffer.alloc(Number(original.size));
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new CaptureProblem("changed");
      offset += bytesRead;
    }
    if (!same(await handle.stat({ bigint: true })) || !same(await fs.lstat(absolute, { bigint: true }))) {
      throw new CaptureProblem("changed");
    }
    return bytes;
  } finally {
    await handle.close();
  }
}
