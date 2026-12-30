/**
 * 基线还原检查预期字节，隔离写回只接受仍为基线或已等于目标的文件。
 * 写入前先核对整批路径与内容哈希，任何预检冲突均不落盘。全程保留暂存区。
 * 日志在首次写入前持久化，逐项记录后再提交，供 recoverApplyJournals 恢复。
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { applyFiles, currentBytes, diskHash, type PreparedWrite } from "./apply-files.ts";
import { GuardedWorkspace } from "./apply-guard.ts";
import type { GitRunner } from "./git-process.ts";
import { assertWritableGitPath, sha256 } from "./baseline.ts";
import { captureProjectPath, isGitMetadata, resolveProjectRoot } from "./project-path.ts";
import { detectGit } from "./status.ts";
import type { ContentReader } from "./worktree.ts";

// These DTOs intentionally mirror task-workspace's apply shapes by name and
// structure (the GitAdapter interface is the shared contract); they are
// defined locally so this CLI-only package stays independent of the CAS.
export interface FileConflict {
  path: string;
  expected: string | null;
  actual: string | null;
}

export interface ConflictReport {
  conflicts: FileConflict[];
  clean: boolean;
}

export interface ApplyResult {
  applied: string[];
  conflicts: FileConflict[];
}

/** Raised when the injected content reader returns mismatched bytes. */
export class GitApplyError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "GitApplyError";
  }
}

export interface BaselineApplyFile {
  path: string;
  /** Hash the workspace file must currently hold (null = must be absent). */
  expectedHash: string | null;
  /** Hash to restore to (null = remove the increment by deleting the file). */
  restoreHash: string | null;
}

/** 仅用于项目根明确的基线事务；读取和权限复核由发起操作的宿主负责。 */
export interface ApplyGuard {
  /** 仅单文件新建可指定，要求文件系统原子拒绝覆盖，不退回替换已有文件。 */
  exclusiveCreate?: boolean;
  read(path: string): Promise<Uint8Array | null>;
  beforeReplace(path: string, first: boolean): Promise<void>;
  /** 最后一次异步核对后，紧邻文件系统操作确认本次批准仍有效。 */
  active?(): boolean;
}

export interface BaselineApplyInput {
  mode: "baseline";
  root: string;
  projectPath?: string;
  files: readonly BaselineApplyFile[];
  readContent: ContentReader;
  guard?: ApplyGuard;
  /** Optional durable-journal hook; see the module header. */
  journal?: ApplyJournalHook;
}

export interface IsolatedApplyFile {
  path: string;
  /** Hash at the fork baseline; null when the file did not exist there. */
  baseHash: string | null;
  /** Hash of the accepted content; null = delete the file. */
  incomingHash: string | null;
}

export interface IsolatedApplyInput {
  mode: "isolated";
  root: string;
  projectPath?: string;
  files: readonly IsolatedApplyFile[];
  readContent: ContentReader;
  /** Optional durable-journal hook; see the module header. */
  journal?: ApplyJournalHook;
}

export type ApplyAcceptedInput = BaselineApplyInput | IsolatedApplyInput;

// ---------------------------------------------------------------------------
// Durable apply-journal hook (structural mirror of task-workspace's
// apply-journal.ts JSON shape; kept local so this CLI-only package stays
// independent of the CAS. Host-level type tests pin the two shapes equal.)
// ---------------------------------------------------------------------------

export interface ApplyJournalEntryDto {
  /** Workspace-relative path. */
  path: string;
  /** On-disk content hash when the transaction started (null: absent). */
  beforeHash: string | null;
  /** Backed-up pre-transaction content ref (null: file was absent). */
  backupRef: string | null;
  /** Hash the file must have after the transaction (null: absent). */
  desiredHash: string | null;
  applied: boolean;
}

export interface ApplyJournalDto {
  transactionId: string;
  createdAt: string;
  root: string;
  committed: boolean;
  entries: ApplyJournalEntryDto[];
}

export interface ApplyJournalHook {
  /** Persists the journal atomically; called before the first write, after
   *  every applied entry, and once more with committed: true. */
  write(journal: ApplyJournalDto): Promise<void>;
  /** Backs up pre-transaction bytes; returns the ref recovery restores from. */
  backup(path: string, bytes: Uint8Array): Promise<string>;
}

/** (path, desired hash) pairs; a null hash means "delete the file". */
type DesiredWrite = { path: string; hash: string | null };

function desiredWrites(input: ApplyAcceptedInput): DesiredWrite[] {
  if (input.mode === "baseline") {
    return input.files.map((file) => ({ path: file.path, hash: file.restoreHash }));
  }
  return input.files.map((file) => ({ path: file.path, hash: file.incomingHash }));
}

/** 事务和恢复日志保留相对于仓库的完整路径，逐次写入都能重新验证项目的父目录。 */
async function applyTarget(git: GitRunner, input: ApplyAcceptedInput) {
  if ("guard" in input && input.guard !== undefined && (input.mode !== "baseline" || input.projectPath !== undefined)) {
    throw new GitApplyError("Guarded writes require a baseline root");
  }
  if (!(await fs.lstat(input.root)).isDirectory() || isGitMetadata(await fs.realpath(input.root))) {
    throw new GitApplyError("Unsafe workspace root");
  }
  if (input.mode === "baseline") {
    const root = await fs.realpath(input.root);
    if (input.projectPath === undefined) {
      if (input.guard === undefined) return { root, input, prefix: "" };
      const files = input.files.map((file) => ({ ...file }));
      const guard = await GuardedWorkspace.capture(root, files, input.guard);
      return { root, input: { ...input, files }, prefix: "", guard };
    }
    await resolveProjectRoot(root, input.projectPath);
    const prefix = input.projectPath + "/";
    const files = input.files.map((file) => {
      assertWritableGitPath(file.path);
      return { ...file, path: prefix + file.path };
    });
    return { root, input: { ...input, files }, prefix };
  }
  const root = await fs.realpath((await detectGit(git, input.root)).root);
  const relative = await captureProjectPath(root, input.root);
  if (relative && input.projectPath !== undefined) throw new GitApplyError("Ambiguous project directory");
  const project = input.projectPath ?? relative;
  if (project === undefined) return { root, input, prefix: "" };
  await resolveProjectRoot(root, project);
  const prefix = project + "/";
  const files = input.files.map((file) => {
    assertWritableGitPath(file.path);
    return { ...file, path: prefix + file.path };
  });
  return { root, input: { ...input, files }, prefix };
}

function projectConflicts(conflicts: FileConflict[], prefix: string): FileConflict[] {
  return prefix ? conflicts.map((item) => ({ ...item, path: item.path.slice(prefix.length) })) : conflicts;
}

async function collectConflicts(
  root: string,
  input: ApplyAcceptedInput,
  guard?: GuardedWorkspace,
): Promise<{ conflicts: FileConflict[]; actualByPath: Map<string, string | null> }> {
  const conflicts: FileConflict[] = [];
  const actualByPath = new Map<string, string | null>();
  if (input.mode === "baseline") {
    for (const file of input.files) {
      assertWritableGitPath(file.path);
      const actual = await diskHash(root, file.path, guard);
      actualByPath.set(file.path, actual);
      if (actual !== file.expectedHash) {
        conflicts.push({ path: file.path, expected: file.expectedHash, actual });
      } else await guard?.verify(file.path, actual !== null);
    }
    return { conflicts, actualByPath };
  }
  for (const file of input.files) {
    assertWritableGitPath(file.path);
    const actual = await diskHash(root, file.path);
    actualByPath.set(file.path, actual);
    if (actual === file.incomingHash || actual === file.baseHash) {
      continue; // already applied (no-op) or still at base (applyable)
    }
    conflicts.push({ path: file.path, expected: file.baseHash, actual });
  }
  return { conflicts, actualByPath };
}

/** Three-way preflight: reports conflicts without touching any file. */
export async function preflightApply(git: GitRunner, input: ApplyAcceptedInput): Promise<ConflictReport> {
  const target = await applyTarget(git, input);
  const { conflicts } = await collectConflicts(target.root, target.input, target.guard);
  return { conflicts: projectConflicts(conflicts, target.prefix), clean: conflicts.length === 0 };
}

/** Existing target mode (POSIX exec bit) preserved across overwrites. */
async function existingMode(root: string, relativePath: string): Promise<number | null> {
  try {
    const lstat = await fs.lstat(path.join(root, ...relativePath.split("/")));
    return lstat.mode & 0o7777;
  } catch {
    return null;
  }
}

/** 先备齐整组的新旧内容和日志，再交给逐项复核的写入器。 */
export async function applyAccepted(git: GitRunner, input: ApplyAcceptedInput): Promise<ApplyResult> {
  const target = await applyTarget(git, input);
  const { applied, conflicts } = await applyAtRoot(target.root, target.input, target.guard);
  return {
    applied: applied.map((name) => name.slice(target.prefix.length)),
    conflicts: projectConflicts(conflicts, target.prefix),
  };
}

async function applyAtRoot(root: string, input: ApplyAcceptedInput, guard?: GuardedWorkspace): Promise<ApplyResult> {
  const { conflicts, actualByPath } = await collectConflicts(root, input, guard);
  if (conflicts.length > 0) {
    return { applied: [], conflicts };
  }

  const prepared: PreparedWrite[] = [];
  for (const file of desiredWrites(input)) {
    let content: Uint8Array | null = null;
    if (file.hash !== null) {
      try {
        content = await input.readContent(file.hash);
      } catch (error) {
        throw new GitApplyError(`task-git: content unreadable for ${file.path}: ${String(error)}`, { cause: error });
      }
      if (sha256(content) !== file.hash) {
        throw new GitApplyError(`task-git: content reader returned bytes not matching the hash for ${file.path}`);
      }
    }
    const beforeHash = actualByPath.get(file.path) ?? null;
    const original = await currentBytes(root, file.path, guard);
    const actual = original === null ? null : sha256(original);
    if (actual !== beforeHash) {
      return { applied: [], conflicts: [{ path: file.path, expected: beforeHash, actual }] };
    }
    const mode = guard ? await guard.verify(file.path, original !== null) :
      original === null ? null : await existingMode(root, file.path);
    prepared.push({ ...file, content, beforeHash, original, mode });
  }

  const hook = input.journal;
  if (!hook) return applyFiles(root, prepared, undefined, guard);
  const entries: ApplyJournalEntryDto[] = [];
  for (const file of prepared) {
    const backupRef = file.original === null ? null : await hook.backup(file.path, file.original);
    if (backupRef !== file.beforeHash) throw new GitApplyError(`Invalid backup for ${file.path}`);
    entries.push({
      path: file.path, beforeHash: file.beforeHash, backupRef, desiredHash: file.hash, applied: false,
    });
  }
  const record: ApplyJournalDto = {
    transactionId: randomUUID(), createdAt: new Date().toISOString(), root, committed: false, entries,
  };
  await hook.write(record);
  return applyFiles(root, prepared, { hook, record }, guard);
}
