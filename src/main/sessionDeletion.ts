import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { routeFileBeside } from "@innocenceharness/harness-electron";
import { legacyTranscriptsRoot, readSessionMetaPrefix, sessionsRoot } from "./sessionFiles";
import { readTranscriptSummary } from "./sessionMetaRecovery";

const markerName = /^\.session-delete\.([A-Za-z0-9_-]+)\.([0-9a-f-]{36})\.(pending|done)$/;
const failure = () => new Error("Could not delete session");

/** 已提交删除的会话可能仍在等待私有目录清理，不能把它带到新根。 */
export function deletedSessionIds(storeDir: string): string[] {
  const ids: string[] = [];
  for (const entry of fs.readdirSync(storeDir, { withFileTypes: true })) {
    const match = markerName.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    if (match[3] === "pending") throw failure();
    ids.push(match[1]!);
  }
  return ids;
}

function isMember(name: string, id: string): boolean {
  if (name === `${id}.jsonl` || name === `${id}.subagents.jsonl`) return true;
  if (!name.startsWith(`${id}_`) || !name.endsWith(".jsonl")) return false;
  const routeId = name.slice(id.length + 1, -".jsonl".length);
  return routeFileBeside(`${id}.jsonl`, id, routeId) !== null;
}

/** 删除只采用两个存储根下实际枚举到的常规文件。索引路径只能用于校验，不能作为删除目标。 */
function members(storeDir: string, id: string, suffix = ""): string[] {
  const files: string[] = [];
  const visit = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const main = `${id}.jsonl`;
    for (const entry of entries) {
      if (entry.isDirectory()) {
        visit(path.join(dir, entry.name));
        continue;
      }
      if (!entry.name.endsWith(suffix)) continue;
      const name = entry.name.slice(0, entry.name.length - suffix.length);
      if (!isMember(name, id)) continue;
      if (!entry.isFile()) throw failure();
      const file = path.join(dir, name);
      if (!suffix) {
        // 有同前缀的独立主文件时拒绝整组操作，不将另一个会话误当作路由。
        if (name === main && entries.some((peer) => peer.name.endsWith(".jsonl") &&
          id.startsWith(peer.name.slice(0, -".jsonl".length) + "_"))) throw failure();
        if (name !== main && !entries.some((peer) => peer.name === main && peer.isFile())) throw failure();
        if (name === main) {
          const meta = readSessionMetaPrefix(file);
          if (meta && meta.id !== id) throw failure();
        } else if (name !== `${id}.subagents.jsonl`) {
          // 旧格式可能在长正文后才写自描述行，有自己的编号即不是本会话的路由。
          const summary = readTranscriptSummary(file, path.basename(name, ".jsonl"));
          if (!summary || summary.meta) throw failure();
        }
      }
      files.push(file);
    }
  };
  for (const root of [sessionsRoot(storeDir), legacyTranscriptsRoot(storeDir)]) {
    const stat = fs.lstatSync(root, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isDirectory()) throw failure();
    visit(root);
  }
  // 暂存先移路由和档案，回滚时先还原主转录。
  return files.sort((a, b) => Number(path.basename(a) === `${id}.jsonl`) - Number(path.basename(b) === `${id}.jsonl`));
}

type DropReviews = (sessionId: string) => Promise<void> | undefined;

function settle(marker: string, files: string[], suffix: string, committed: boolean, drop?: () => Promise<void> | undefined) {
  for (const file of files.reverse()) {
    if (committed) {
      fs.rmSync(file + suffix, { force: true });
    } else {
      if (fs.lstatSync(file, { throwIfNoEntry: false })) throw failure();
      fs.renameSync(file + suffix, file);
    }
  }
  // 已提交标记覆盖转录和快照两组文件。快照被占用或程序在清理中退出时，启动后继续。
  const pending = committed && drop?.();
  const finish = () => fs.rmSync(marker, { force: true });
  if (pending) void pending.then(finish).catch(() => {});
  else finish();
}

/** 启动扫描前恢复中断的删除。未提交的撤回，已提交的仅重试清理，不允许恢复已删除会话。 */
export function recoverSessionDeletions(storeDir: string, deletingId?: string, drop?: DropReviews): void {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(storeDir, { withFileTypes: true }); }
  catch (error) {
    if (deletingId && (error as NodeJS.ErrnoException).code !== "ENOENT") throw failure();
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const match = markerName.exec(entry.name);
    if (!match) continue;
    const [, id, nonce, phase] = match;
    if (deletingId && id !== deletingId) continue;
    const suffix = `.${nonce}.deleting`;
    try {
      settle(path.join(storeDir, entry.name), members(storeDir, id!, suffix), suffix, phase === "done", () => drop?.(id!));
    } catch {
      // 不覆盖后来写入的新文件。保留标记和剩余暂存文件，下次启动再试。
      if (deletingId && phase === "pending") throw failure();
    }
  }
}

/** 索引成功替换之前，全部文件均可原位撤回。暂存名不参与转录扫描。 */
export function deleteSessionFiles(
  storeDir: string, id: string, file: string | undefined, commitIndex: () => void, drop?: DropReviews,
): void {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw failure();
  recoverSessionDeletions(storeDir, id, drop);
  const nonce = randomUUID();
  const suffix = `.${nonce}.deleting`;
  const marker = path.join(storeDir, `.session-delete.${id}.${nonce}`);
  const pending = marker + ".pending";
  const done = marker + ".done";
  const moved: string[] = [];
  try {
    const files = members(storeDir, id);
    if ((file || files.length) &&
        (!file || path.basename(file) !== `${id}.jsonl` || !files.includes(path.normalize(file)))) throw failure();
    fs.writeFileSync(pending, "", { flag: "wx", mode: 0o600, flush: true });
    try {
      for (const target of files) {
        fs.renameSync(target, target + suffix);
        moved.push(target);
      }
      commitIndex();
      fs.renameSync(pending, done);
    } catch {
      settle(pending, moved, suffix, false);
      throw failure();
    }
  } catch {
    throw failure();
  }
  try { settle(done, moved, suffix, true, () => drop?.(id)); }
  catch { /* 已提交的文件对扫描不可见，清理失败由下次启动处理。 */ }
}
