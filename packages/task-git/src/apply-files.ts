import fs from "node:fs/promises";
import { checkedFilePath } from "@innocenceharness/secure-storage-node";
import { sha256, writeGitFile } from "./baseline.ts";
import type { ApplyJournalDto, ApplyJournalHook, ApplyResult, FileConflict } from "./apply.ts";

export interface PreparedWrite {
  path: string;
  hash: string | null;
  content: Uint8Array | null;
  beforeHash: string | null;
  original: Uint8Array | null;
  mode: number | null;
}

export async function currentBytes(root: string, relativePath: string): Promise<Uint8Array | null> {
  try {
    return await fs.readFile(await checkedFilePath(root, relativePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function diskHash(root: string, relativePath: string): Promise<string | null> {
  const bytes = await currentBytes(root, relativePath);
  return bytes === null ? null : sha256(bytes);
}

class WriteConflict extends Error {
  readonly conflict: FileConflict;
  constructor(conflict: FileConflict) {
    super(`File changed during apply: ${conflict.path}`);
    this.conflict = conflict;
  }
}

async function verify(root: string, path: string, expected: string | null): Promise<void> {
  const actual = await diskHash(root, path);
  if (actual !== expected) throw new WriteConflict({ path, expected, actual });
}

/** 正向写入、回滚和被占用后的重试都必须核对将被替换的字节。 */
async function replace(root: string, file: PreparedWrite, undo = false): Promise<void> {
  const expected = undo ? file.hash : file.beforeHash;
  const content = undo ? file.original : file.content;
  const check = () => verify(root, file.path, expected);
  if (file.beforeHash === file.hash) return check();
  if (content !== null) return writeGitFile(root, file.path, content, file.mode, check);
  const target = await checkedFilePath(root, file.path);
  await check();
  await fs.unlink(target);
}

interface Journal {
  hook: ApplyJournalHook;
  record: ApplyJournalDto;
}

/** 持久化只含本次实际落盘项的未完成事务。中途退出仍可按原有恢复流程撤销。 */
async function rollback(root: string, applied: PreparedWrite[], journal?: Journal): Promise<FileConflict[]> {
  if (journal && applied.length) {
    const entries = journal.record.entries.slice(0, applied.length).map((entry) => ({ ...entry, applied: false }));
    await journal.hook.write({ ...journal.record, entries, committed: false });
  }
  const conflicts: FileConflict[] = [];
  for (const file of [...applied].reverse()) {
    if (file.beforeHash === file.hash) continue;
    try {
      await replace(root, file, true);
    } catch (error) {
      // 先前写过的目标也可能已被用户再次编辑，此时只报告差异，不动当前字节。
      if (!(error instanceof WriteConflict)) throw error;
      conflicts.push(error.conflict);
    }
  }
  if (journal) await journal.hook.write({ ...journal.record, committed: true, entries: [] });
  return conflicts;
}

export async function applyFiles(root: string, files: PreparedWrite[], journal?: Journal): Promise<ApplyResult> {
  const applied: PreparedWrite[] = [];
  const abort = async (error: unknown): Promise<ApplyResult> => {
    const conflicts = await rollback(root, applied, journal);
    if (!(error instanceof WriteConflict)) throw error;
    return { applied: [], conflicts: [error.conflict, ...conflicts.filter((item) => item.path !== error.conflict.path)] };
  };
  try {
    // 准备备份和日志可能耗时。首次写入前检查整批，以后在每次替换前单独重查。
    for (const file of files) await verify(root, file.path, file.beforeHash);
  } catch (error) {
    return abort(error);
  }
  for (const [index, file] of files.entries()) {
    try {
      await replace(root, file);
    } catch (error) {
      return abort(error);
    }
    applied.push(file);
    if (journal) {
      journal.record.entries[index]!.applied = true;
      await journal.hook.write(journal.record);
    }
  }
  try {
    // 等待后续文件落盘时，用户也可能改动已经完成的首项。
    for (const file of applied) await verify(root, file.path, file.hash);
  } catch (error) {
    return abort(error);
  }
  if (journal) await journal.hook.write({ ...journal.record, committed: true });
  return { applied: applied.map((file) => file.path), conflicts: [] };
}
