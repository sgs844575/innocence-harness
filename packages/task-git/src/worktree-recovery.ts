import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { checkedFilePath } from "@innocenceharness/secure-storage-node";
import { assertWritableGitPath, overlayBaselineAt, sha256, writeGitFile } from "./baseline.ts";
import type { GitRunner } from "./git-process.ts";
import { isGitMetadata, resolveProjectRoot } from "./project-path.ts";
import type { RecoverWorktreeInput, WorktreeInfo, WorktreeLease } from "./worktree.ts";

export class GitRecoveryError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GitRecoveryError";
  }
}

function required(test: unknown, reason: string): asserts test {
  if (!test) throw new GitRecoveryError("task-git: " + reason);
}

async function entry(location: string) {
  try { return await fs.lstat(location, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function id(info: BigIntStats) {
  return [info.dev, info.ino, info.birthtimeNs].join(":");
}

function stamp(info: BigIntStats | null) {
  if (!info) return null;
  required(info.isFile() && info.nlink === 1n, "unexpected recovery file identity");
  return [id(info), info.mode, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

async function directory(location: string) {
  const info = await entry(location);
  required(info && info.isDirectory() && !info.isSymbolicLink(), "missing or redirected worktree directory");
  return id(info);
}

/** 只读核实双向指针。覆盖路径或读到多行、过大的记录时不猜测原来的指向。 */
async function pointer(file: string) {
  const before = await entry(file);
  const problem = "missing or ambiguous worktree pointer";
  required(before && before.isFile() && before.nlink === 1n && before.size > 0n && before.size <= 65536n, problem);
  const check = (info: BigIntStats | null) => required(info && info.isFile() && info.nlink === 1n &&
    id(info) === id(before) && info.size === before.size && info.ctimeNs === before.ctimeNs, problem);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    check(await handle.stat({ bigint: true }));
    const bytes = Buffer.alloc(Number(before.size));
    required((await handle.read(bytes)).bytesRead === bytes.length, problem);
    check(await entry(file));
    const line = new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r?\n$/, "");
    required(line && !/[\r\n\0]/.test(line), problem);
    return line;
  } finally { await handle.close(); }
}

const same = (a: string, b: string) => !path.relative(a, b);

/** 由仓库工具解析实际根、管理目录和公共元数据。原项目本身也可能是链接工作树。 */
async function metadata(git: GitRunner, root: string) {
  const result = await git(["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], root);
  const fields = result.stdout.toString("utf8").replace(/\r?\n$/, "").split(/\r?\n/);
  required(fields.length === 3 && fields.every(Boolean), "unrecognized repository metadata");
  const [top, admin, common] = await Promise.all(fields.map(name => fs.realpath(path.resolve(root, name))));
  required(same(top, await fs.realpath(root)), "unexpected repository root");
  return { top, admin, common };
}

type Registrations = () => Promise<WorktreeInfo[]>;

async function registered(list: Registrations, baseCommit: string) {
  const rows = await list();
  required(rows.length <= 1 && rows.every(row => row.detached && !row.branch && row.head === baseCommit),
    "unexpected worktree registration, branch or base commit");
  return rows.length === 1;
}

async function validateTree(git: GitRunner, lease: WorktreeLease, common: string) {
  const { path: root, baseCommit } = lease;
  const rootId = await directory(root);
  const marker = path.join(root, ".git");
  const record = await pointer(marker);
  required(record.startsWith("gitdir: "), "invalid worktree pointer");
  const admin = path.resolve(root, record.slice("gitdir: ".length));
  const adminId = await directory(admin);
  const registry = path.join(common, "worktrees");
  await directory(registry);
  required(same(path.dirname(await fs.realpath(admin)), registry), "worktree belongs to another repository");
  const reverse = await pointer(path.join(admin, "gitdir"));
  required(same(await fs.realpath(path.resolve(admin, reverse)), await fs.realpath(marker)), "mismatched worktree pointer");
  required(await pointer(path.join(admin, "HEAD")) === baseCommit, "worktree is not detached at its base commit");
  const actual = await metadata(git, root);
  required(same(actual.common, common) && same(actual.admin, await fs.realpath(admin)) &&
    rootId === await directory(root) && adminId === await directory(admin) && record === await pointer(marker),
    "worktree identity changed");
  return { rootId, adminId, marker: stamp(await entry(marker)) };
}

/** 标记先于创建工作树持久化。崩溃或重放失败后不允许把半恢复目录认成用户完整工作区。 */
async function beginRecovery(file: string) {
  const token = randomUUID();
  const handle = await fs.open(file, "wx", 0o600);
  try {
    await handle.writeFile(token, "utf8");
    await handle.sync();
    const saved = id(await handle.stat({ bigint: true }));
    const held = async () => {
      const current = await entry(file);
      required(current?.isFile() && current.nlink === 1n && id(current) === saved, "recovery marker changed");
    };
    const finish = async () => {
      await held();
      required(await pointer(file) === token, "recovery marker changed");
      await fs.unlink(file);
    };
    return { held, finish };
  } finally { await handle.close(); }
}

type CheckOwner = () => Promise<void>;

/** 只在重建时记录本轮将要覆盖或删除的原件。读取内容期间出现的用户修改不可再重放。 */
async function guardFiles(root: string, files: ReadonlySet<string>, owned?: CheckOwner) {
  if (!owned) return;
  await owned();
  const states = new Map<string, BigIntStats | null>();
  for (const name of files) {
    assertWritableGitPath(name);
    const original = await entry(await checkedFilePath(root, name));
    stamp(original);
    states.set(name, original);
  }
  return {
    async check(name: string) {
      await owned();
      const current = await entry(await checkedFilePath(root, name));
      required(states.has(name) && stamp(current) === stamp(states.get(name)!), "worktree file changed during recovery");
    },
    mode(name: string) {
      const original = states.get(name);
      return original ? Number(original.mode & 0o7777n) : null;
    },
  };
}

/** 全部调用仍按同一规则检验检查点内容；可验证的现存工作树在保留模式下不会进入这里。 */
export async function replay(
  lease: WorktreeLease, input: RecoverWorktreeInput, fresh?: { git: GitRunner; owned: CheckOwner },
) {
  const { baseline } = input;
  const files = input.checkpointFiles.map(file => {
    assertWritableGitPath(file.path);
    return { ...file, target: baseline.projectPath ? baseline.projectPath + "/" + file.path : file.path };
  });
  // 整轮只取一次原件身份。检查点已经决定最终内容的路径不再先写一遍基线，
  // 否则阶段切换时无法分辨自己的写入与用户在此期间保存的文件。
  const initial = new Set(baseline.entries.map(item => item.path));
  const checkpoint = new Set(files.map(file => file.target));
  const guard = await guardFiles(lease.path, new Set([...initial, ...checkpoint]), fresh?.owned);
  if (fresh) {
    // 初次记录时文件就可能被用户保存过。先核实新检出的整棵树仍干净，再逐个核实原件身份。
    await fresh.owned();
    const status = await fresh.git(["status", "--porcelain=v2", "-z", "--untracked-files=all",
      "--ignored=matching", "--ignore-submodules=none"], lease.path);
    required(!status.stdout.length, "new worktree changed before recovery");
  }
  const overlay = guard ? { ...baseline, entries: baseline.entries.filter(item => !checkpoint.has(item.path)) } : baseline;
  await overlayBaselineAt(lease.path, overlay, guard?.check);
  for (const { target, hash, path: name } of files) {
    const check = guard && (() => guard.check(target));
    if (hash === null) {
      const location = await checkedFilePath(lease.path, target);
      await check?.();
      await fs.rm(location, { force: true });
      continue;
    }
    let content: Uint8Array;
    try {
      content = await input.readContent(hash);
    } catch (error) {
      throw new GitRecoveryError("task-git: checkpoint content unreadable for " + name, { cause: error });
    }
    required(sha256(content) === hash, "checkpoint content hash mismatch for " + name);
    let mode = guard?.mode(target) ?? null;
    if (guard && initial.has(target)) {
      // 重叠文件沿用本应由基线带来的当前源模式，不读取或发布中间正文。
      const source = await entry(await checkedFilePath(baseline.root, target));
      mode = source ? Number(source.mode & 0o7777n) : null;
    }
    await check?.();
    await writeGitFile(lease.path, target, content, mode, check);
  }
}

export async function preserveOrRebuild(
  git: GitRunner, input: RecoverWorktreeInput, lease: WorktreeLease, list: Registrations,
): Promise<void> {
  const { path: root, baseCommit, repoRoot } = lease;
  const parent = path.dirname(root);
  const marker = path.join(parent, "." + path.basename(root) + ".rebuilding");
  try {
    required(path.isAbsolute(input.path) && root !== parent && !isGitMetadata(root) &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseCommit), "invalid recovery destination or commit");
    const repo = await metadata(git, repoRoot);
    required(same(await fs.realpath(input.baseline.root), repo.top), "baseline belongs to another repository");
    const pending = "incomplete prior worktree recovery; inspect " + marker;
    required(!await entry(marker), pending);
    const known = await registered(list, baseCommit);
    if (await entry(root)) {
      required(known, "existing directory is not a registered worktree");
      await directory(parent);
      required(!same(await fs.realpath(root), repo.top), "cannot adopt the source workspace");
      await validateTree(git, lease, repo.common);
      await resolveProjectRoot(root, input.baseline.projectPath);
      required(!await entry(marker), pending);
      return;
    }

    await fs.mkdir(parent, { recursive: true });
    const parentId = await directory(parent);
    const { held, finish } = await beginRecovery(marker);
    let created = false;
    try {
      required(parentId === await directory(parent) && !await entry(root), "worktree appeared before recovery");
      // 仅定向替换缺失的旧登记。全库清理会误删不属于本任务的离线登记。
      await git(["worktree", "add", "--detach", ...(known ? ["--force"] : []), root, baseCommit], repoRoot);
      created = true;
      const original = await validateTree(git, lease, repo.common);
      const owned = async () => {
        await held();
        required(original.rootId === await directory(root) && original.marker &&
          original.marker === stamp(await entry(path.join(root, ".git"))), "worktree changed during recovery");
      };
      await replay(lease, input, { git, owned });
      await owned();
      const after = await validateTree(git, lease, repo.common);
      required(parentId === await directory(parent) && await registered(list, baseCommit) &&
        original.rootId === after.rootId && original.adminId === after.adminId, "worktree changed during recovery");
      await finish();
    } catch (error) {
      // 不删除部分工作树，里面可能已有用户文件。只有确定仍未创建时才撤销本次标记。
      if (!created && parentId === await directory(parent) && !await entry(root)) await finish();
      throw error;
    }
  } catch (error) {
    if (error instanceof GitRecoveryError) throw error;
    throw new GitRecoveryError("task-git: cannot verify or rebuild worktree: " + root, { cause: error });
  }
}
