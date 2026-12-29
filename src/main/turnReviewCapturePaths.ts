import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { checkedFilePath, isSafeRelativePath } from "@innocenceharness/secure-storage-node";
import { isGitInternal } from "@innocenceharness/task-core";
import { TurnReviewReadError as CaptureProblem, type TurnReviewIssue } from "@innocenceharness/task-workspace";
export { CaptureProblem };
export { readTurnReviewBytes as captureBytes } from "@innocenceharness/task-workspace";

const execute = promisify(execFile);
const excluded = new Set([
  ".innocence", ".hg", ".svn", ".vite", ".cache", ".next", ".nuxt", ".venv",
  "node_modules", "vendor", "out", "dist", "build", "coverage", "target", "__pycache__",
  ".ssh", ".gnupg", ".aws", ".kube", ".npmrc", ".netrc", ".pypirc", ".git-credentials",
]);
const sensitive = /(?:^|[._-])(?:env|credentials?|secrets?|passwords?|tokens?|api[-_]?keys?|private[-_]?keys?|id_(?:rsa|dsa|ecdsa|ed25519))(?:[._-]|$)|\.(?:pem|key|p12|pfx|keystore)$/i;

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
