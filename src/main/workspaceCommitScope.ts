import { copyFile, lstat, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { WorkspaceGitExecOptions } from "./workspaceCommit";
import { prepareCommitGuard } from "./workspaceCommitGuard";

type Exec = NonNullable<WorkspaceGitExecOptions["exec"]>;

interface CommitScope {
  prefix: string;
  gitDir: string;
  index: string;
  head: string;
}

export type WorkspaceCommitScopeError =
  | "scope-unavailable" | "scope-operation" | "scope-changed" | "scope-outside" | "scope-empty";

export class CommitScopeError extends Error {
  readonly code: WorkspaceCommitScopeError;
  constructor(code: WorkspaceCommitScopeError) {
    super(code);
    this.code = code;
  }
}

export function readOptions() {
  return { windowsHide: true, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" }, maxBuffer: 16 * 1024 * 1024 };
}

// 对比范围内每项改动的路径、类型、权限和完整对象编号，路径用零字节分隔。
export async function stagedStamp(root: string, exec: Exec, index?: string): Promise<Buffer> {
  const options = readOptions();
  const { stdout } = await exec("git", [
    "-C", root, "diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "--no-relative",
    "--ignore-submodules=none", "-z", "--", ".",
  ], { ...options, env: index ? { ...options.env, GIT_INDEX_FILE: index } : options.env, encoding: "buffer" });
  return Buffer.from(stdout);
}

async function exists(file: string): Promise<boolean> {
  try {
    await lstat(file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

// 状态头同时包含提交和分支，覆盖空仓、游离状态及同一提交上的分支切换。
async function headStamp(root: string, exec: Exec): Promise<string> {
  const { stdout } = await exec("git", [
    "-C", root, "status", "--porcelain=v2", "--branch", "--no-ahead-behind", "-uno", "--", ".",
  ], readOptions());
  const [oid, branch] = stdout.split("\n", 2);
  if (!oid?.startsWith("# branch.oid ") || !branch?.startsWith("# branch.head ")) {
    throw new CommitScopeError("scope-unavailable");
  }
  return `${oid}\n${branch}`;
}

export async function commitScope(root: string, exec: Exec): Promise<CommitScope | null> {
  const { stdout } = await exec("git", ["-C", root, "rev-parse", "--show-prefix"], readOptions());
  const prefix = stdout.replace(/\r?\n$/, "");
  if (!prefix) return null;
  const { stdout: locations } = await exec("git", [
    "-C", root, "rev-parse", "--absolute-git-dir", "--path-format=absolute", "--git-path", "index",
  ], readOptions());
  const [gitDir, index, ...rest] = locations.replace(/\r?\n$/, "").split(/\r?\n/);
  if (!gitDir || !index || rest.length || !path.isAbsolute(gitDir) || !path.isAbsolute(index)) {
    throw new CommitScopeError("scope-unavailable");
  }
  const pending = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"];
  const markers = [...pending.map((name) => path.join(gitDir, name)), `${index}.lock`];
  if ((await Promise.all(markers.map(exists))).some(Boolean)) {
    throw new CommitScopeError("scope-operation");
  }
  return { prefix, gitDir, index, head: await headStamp(root, exec) };
}

export async function assertCommitScope(root: string, exec: Exec, scope: CommitScope): Promise<void> {
  const current = await commitScope(root, exec);
  if (current?.head !== scope.head || current.prefix !== scope.prefix ||
    current.gitDir !== scope.gitDir || current.index !== scope.index) {
    throw new CommitScopeError("scope-changed");
  }
}

/**
 * 带路径的 commit 会读取工作区字节，覆盖用户的部分暂存选择。
 * 只读复制暂存区，在副本中将目录外的路径恢复到 HEAD。空仓中 HEAD 代表空树。
 * 正常提交保留签名和钩子。成功、失败均不把副本写回原索引。
 */
export async function commitSubdirectory(root: string, message: string, exec: Exec, scope: CommitScope, reviewed?: Buffer) {
  if (!await exists(scope.index)) throw new CommitScopeError("scope-empty");
  const base = await realpath(tmpdir());
  const dir = await mkdtemp(path.join(base, "ih-commit-index-"));
  try {
    const index = path.join(dir, "index");
    const before = await stat(scope.index, { bigint: true });
    const expected = reviewed ?? await stagedStamp(root, exec);
    await copyFile(scope.index, index);
    const options = { ...readOptions(), env: { ...process.env, GIT_INDEX_FILE: index } };
    await exec("git", ["-C", root, "reset", "-q", "HEAD", "--", ":/", ":(exclude)."], options);
    // 不依赖排除式匹配的效果。禁用改名折叠，逐路径核对副本准备提交的全部文件。
    const { stdout } = await exec("git", [
      "-C", root, "diff", "--cached", "--no-relative", "--name-only", "--no-renames", "--ignore-submodules=none", "-z",
    ], options);
    if (!stdout) throw new CommitScopeError("scope-empty");
    if (stdout.split("\0").some((file) => file && !file.startsWith(scope.prefix))) {
      throw new CommitScopeError("scope-outside");
    }
    if (!expected.equals(await stagedStamp(root, exec, index))) throw new CommitScopeError("scope-changed");
    const { stdout: tree } = await exec("git", ["-C", root, "write-tree"], options);
    const guard = await prepareCommitGuard(root, exec, dir, tree.trim(), scope.head);
    if (!guard) throw new CommitScopeError("scope-unavailable");
    await assertCommitScope(root, exec, scope);
    const after = await stat(scope.index, { bigint: true });
    if (before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs) {
      throw new CommitScopeError("scope-changed");
    }
    try {
      return await exec("git", ["-C", root, ...guard.args, "commit", "-m", message], {
        ...options,
        env: { ...options.env, ...guard.env },
      });
    } catch (error) {
      if (await exists(guard.rejected)) throw new CommitScopeError("scope-changed");
      throw error;
    }
  } finally {
    if (path.dirname(dir) === base && path.basename(dir).startsWith("ih-commit-index-")) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}
