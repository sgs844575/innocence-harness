import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  evidence, inspect, isMarker, isTranscript, requireMigration, verifyEntry, verifyParents, verifyRoot, writable, type RootEvidence,
} from "./dataRootProof";
import type { SessionMerge } from "./dataRootSessions";
import { fileDigest, type CopyTransaction } from "./dataRootTransaction";
import { openDocumentFile, replaceDocumentFile } from "./localDocumentFile";
import { copyAttachmentContent } from "./pendingAttachments";
import { copyTurnReviews } from "./turnReviewMigration";

const managedElsewhere = new Set([
  "pending-inputs", "automations.json", "automations.json.ownership", "budgets.json", "budgets.json.ownership", "turn-review", "content",
  "sessions", "transcripts", "sessions.json", "sidebar.json",
]);

/** 只要求准备写入的目标可写。独有会话及其只读档案仍可原地保留。 */
export function checkDestinations(source: RootEvidence, target: RootEvidence, merge: SessionMerge) {
  const visited = new Set<string>();
  function check(relative: string) {
    while (relative !== "." && !visited.has(relative)) {
      if (target.files.has(relative)) writable(path.join(target.root, relative));
      visited.add(relative);
      relative = path.dirname(relative);
    }
  }
  for (const [relative] of source.files) {
    if (!managedElsewhere.has(relative.split(path.sep, 1)[0]!) && !isMarker(relative)) check(relative);
  }
  for (const name of merge.transfers.values()) check(name);
  for (const name of merge.documents.keys()) check(name);
  if (source.files.has("content")) check(path.join("content", "index.json"));
}

export function beginCopy(source: RootEvidence, target: RootEvidence) {
  verifyRoot(source);
  verifyRoot(target);
  if (!target.identity) {
    fs.mkdirSync(target.root, { mode: 0o700 });
    const created = inspect(target.root);
    requireMigration(created?.directory);
    target.identity = created.stamp;
  }
}

async function copyFile(source: RootEvidence, target: RootEvidence, from: string, to: string, changes: CopyTransaction) {
  const input = path.join(source.root, from);
  const output = path.join(target.root, to);
  verifyParents(source, from);
  verifyParents(target, to, true);
  verifyEntry(source, from);
  verifyEntry(target, to);
  const temp = path.join(path.dirname(output), randomUUID() + ".tmp");
  // 不在旧目标文件上截断写入。复制失败保留原件，且不跟随被替换的目标。
  await fs.promises.copyFile(input, temp, fs.constants.COPYFILE_EXCL);
  verifyParents(target, to);
  const copied = inspect(temp);
  requireMigration(copied && !copied.directory);
  try {
    requireMigration(copied.size === source.files.get(from)?.size);
    const expected = source.files.get(from)?.digest;
    const digest = expected || target.files.has(to) ? await fileDigest(temp, copied) : undefined;
    requireMigration(!expected || digest === expected);
    await changes.preserve(to);
    verifyParents(source, from);
    verifyParents(target, to);
    verifyEntry(source, from);
    verifyEntry(target, to);
    requireMigration(inspect(temp)?.stamp === copied.stamp);
    try {
      fs.renameSync(temp, output);
    } catch (error) {
      // 可能仅丢失更名回执。只登记仍可由临时文件身份确认的安装，随后按原错误回退。
      verifyParents(target, to);
      const entry = inspect(output);
      if (!inspect(temp) && entry?.objectId === copied.objectId) changes.record(to, { ...entry, digest });
      throw error;
    }
    verifyParents(target, to);
    const installed = inspect(output);
    requireMigration(installed && installed.objectId === copied.objectId && installed.size === copied.size);
    changes.record(to, { ...installed, digest });
    if (digest) requireMigration(await fileDigest(output, installed) === digest);
  } catch (error) {
    try {
      verifyParents(target, to);
      if (inspect(temp)?.stamp === copied.stamp) fs.unlinkSync(temp);
    } catch { /* 只回收能确认归属的临时文件。 */ }
    throw error;
  }
}

/** 同步发布前检查会话目录全集，不能放过复制期间新出现的同号文件或新的删除记录。 */
export function verifySessionFiles(tree: RootEvidence) {
  verifyRoot(tree);
  let seen = 0;
  const visit = (name: string) => {
    seen++;
    verifyEntry(tree, name);
    if (tree.files.get(name)?.directory) {
      for (const child of fs.readdirSync(path.join(tree.root, name))) visit(path.join(name, child));
    }
  };
  const relevant = (name: string) => isTranscript(name) || isMarker(name) || name === "sessions.json" || name === "sidebar.json";
  for (const item of fs.readdirSync(tree.root)) if (relevant(item)) visit(item);
  for (const item of tree.files.keys()) if (relevant(item)) seen--;
  requireMigration(seen === 0);
}

export async function copyReviewed(
  source: RootEvidence, target: RootEvidence, merge: SessionMerge, changes: CopyTransaction,
) {
  async function publish(relative: string, text: string) {
    await changes.preserve(relative);
    verifyParents(target, relative);
    verifyEntry(target, relative);
    const file = path.join(target.root, relative);
    const previous = openDocumentFile(file).version;
    const { stamp } = replaceDocumentFile(file, previous, text, () => {
      verifyParents(target, relative);
      verifyEntry(target, relative);
      return true;
    });
    requireMigration(stamp);
    changes.record(relative, { ...evidence(stamp.file), digest: stamp.digest });
  }
  verifySessionFiles(source);
  verifySessionFiles(target);
  if (source.files.has("content")) {
    const index = path.join("content", "index.json");
    verifyParents(target, index, true);
    verifyEntry(target, index);
    const file = path.join(target.root, index);
    const prior = openDocumentFile(file).version.stamp;
    await copyAttachmentContent(source.root, target.root, async (text) => {
      // 私有存储打开时会加固权限，允许 ctime 单独变化，但必须仍是原文件和原文。
      if (prior) {
        verifyParents(target, index);
        const next = openDocumentFile(file).version.stamp;
        requireMigration(next && next.digest === prior.digest && next.file.dev === prior.file.dev &&
          next.file.ino === prior.file.ino && next.file.birthtimeNs === prior.file.birthtimeNs &&
          next.file.mtimeNs === prior.file.mtimeNs);
        target.files.set(index, { ...evidence(next.file), digest: next.digest });
      }
      await publish(index, text);
    });
  }
  if (source.files.has("turn-review")) await copyTurnReviews(source.root, target.root, changes.defer);
  for (const [relative, item] of source.files) {
    if (managedElsewhere.has(relative.split(path.sep, 1)[0]!) || isMarker(relative)) continue;
    if (item.directory) verifyParents(target, path.join(relative, ".check"), true);
    else await copyFile(source, target, relative, relative, changes);
  }
  for (const [from, to] of merge.transfers) await copyFile(source, target, from, to, changes);
  for (const [relative, text] of merge.documents) await publish(relative, text);
}
