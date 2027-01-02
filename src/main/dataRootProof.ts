import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { DataRootFailure } from "../shared/dataRootMigration";
import { guardDataRootTarget } from "./dataRoot";
import { openDocumentFile } from "./localDocumentFile";
import { APP_DATA_ENTRIES } from "./userDataRoot";

export class MigrationFailure extends Error {
  constructor(readonly reason: DataRootFailure) { super(reason); }
}

export function requireMigration(value: unknown, reason: DataRootFailure = "changed"): asserts value {
  if (!value) throw new MigrationFailure(reason);
}

export interface FileEvidence {
  directory: boolean;
  objectId: string;
  stamp: string;
  size: number;
  modified: number;
  digest?: string;
}

export interface RootEvidence {
  root: string;
  parent: string;
  identity?: string;
  contents?: string;
  existing: boolean;
  files: Map<string, FileEvidence>;
}

export function evidence(stat: fs.BigIntStats): FileEvidence {
  const directory = stat.isDirectory();
  requireMigration(!stat.isSymbolicLink() && (directory || stat.isFile() && stat.nlink === 1n), "unsafe");
  const objectId = [stat.dev, stat.ino].join("/");
  const identity = [objectId, stat.birthtimeNs].join("/");
  return {
    directory, objectId, stamp: directory ? identity : [identity, stat.size, stat.mtimeNs, stat.ctimeNs].join("/"),
    size: Number(stat.size), modified: Number(stat.mtimeNs / 1_000_000n),
  };
}

export function inspect(file: string) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return stat && evidence(stat);
}

/** 校验整条目录链，拒绝中途改指向的链接和父目录别名。 */
function directoryId(directory: string) {
  let current = path.parse(directory).root;
  let id: string | undefined;
  for (const name of ["", ...path.relative(current, directory).split(path.sep).filter(Boolean)]) {
    current = path.join(current, name);
    const entry = inspect(current);
    requireMigration(entry?.directory, "unsafe");
    id = entry.stamp;
  }
  requireMigration(id, "unsafe");
  return id;
}

export function writable(directory: string) {
  try {
    requireMigration(fs.statSync(directory).mode & 0o222, "readOnly");
    fs.accessSync(directory, fs.constants.W_OK);
  } catch { throw new MigrationFailure("readOnly"); }
}

export function reviewTarget(parent: string, current: string): string {
  requireMigration(typeof parent === "string" && path.isAbsolute(parent) && parent === parent.trim(), "unsafe");
  const guard = guardDataRootTarget(parent, current);
  if (!guard.ok) throw new MigrationFailure(guard.reason);
  // 短路径和长路径可以指向同一目录，亦须按实际位置判定包含关系。
  const real = guardDataRootTarget(fs.realpathSync.native(parent), fs.realpathSync.native(current));
  if (!real.ok) throw new MigrationFailure(real.reason);
  writable(path.dirname(guard.target));
  return guard.target;
}

export function verifyRoot(tree: RootEvidence) {
  requireMigration(directoryId(path.dirname(tree.root)) === tree.parent);
  if (tree.identity) requireMigration(directoryId(tree.root) === tree.identity);
  else requireMigration(!inspect(tree.root));
}

export function verifyEntry(tree: RootEvidence, name: string) {
  const entry = inspect(path.join(tree.root, name));
  requireMigration(entry?.stamp === tree.files.get(name)?.stamp);
}

/** 逐段建立缺失目录。已有目录必须仍为确认时的原目录。 */
export function verifyParents(tree: RootEvidence, relative: string, create = false) {
  verifyRoot(tree);
  let dir = "";
  for (const part of relative.split(path.sep).slice(0, -1)) {
    dir = path.join(dir, part);
    verifyEntry(tree, dir);
    const prior = tree.files.get(dir);
    if (prior) requireMigration(prior.directory);
    else {
      requireMigration(create);
      const full = path.join(tree.root, dir);
      fs.mkdirSync(full, { mode: 0o700 });
      const entry = inspect(full);
      requireMigration(entry?.directory);
      tree.files.set(dir, entry);
    }
  }
}

const managed = new Set([...APP_DATA_ENTRIES, "transcripts", "automations.json.ownership"]);
const top = (rel: string) => rel.split(path.sep, 1)[0]!;
export const isTranscript = (rel: string) => ["sessions", "transcripts"].includes(top(rel));
export const isMarker = (rel: string) => rel.startsWith(".session-delete.");

const MAX_ENTRIES = 100_000;
const MAX_DEPTH = 48;
const MAX_BYTES = 1024 ** 4;

/** 不创建目标、不修索引、不取租约。超限及任何不可读目录都按资料未知处理。 */
export async function reviewTree(root: string, destination: boolean, current: () => boolean): Promise<RootEvidence> {
  const parent = directoryId(path.dirname(root));
  const stat = inspect(root);
  const tree: RootEvidence = { root, parent, existing: false, files: new Map() };
  if (!stat) {
    requireMigration(destination, "unknown");
    return tree;
  }
  tree.identity = directoryId(root);
  if (destination) {
    writable(root);
    tree.contents = fs.lstatSync(root, { bigint: true }).mtimeNs.toString();
  }
  let entries = 0, bytes = 0;
  async function walk(dir: string, depth: number) {
    requireMigration(depth <= MAX_DEPTH, "unknown");
    const folder = fs.opendirSync(path.join(root, dir));
    try {
      for (let entry; (entry = folder.readSync());) {
        requireMigration(++entries <= MAX_ENTRIES, "unknown");
        if (entries % 200 === 0) {
          await setImmediate();
          requireMigration(current());
          verifyRoot(tree);
          if (dir) requireMigration(directoryId(path.join(root, dir)) === tree.files.get(dir)?.stamp);
        }
        if (!dir) tree.existing = true;
        const name = path.join(dir, entry.name);
        if (!dir && !managed.has(name) && !isMarker(name)) {
          // 有大小写别名时，启动读取的目录必须和审查的目录相同。
          requireMigration(!managed.has(name.toLowerCase()), "unsafe");
          continue;
        }
        const file = inspect(path.join(root, name));
        requireMigration(file);
        bytes += file.size;
        requireMigration(bytes <= MAX_BYTES, "unknown");
        tree.files.set(name, file);
        if (file.directory) await walk(name, depth + 1);
      }
    } finally {
      folder.closeSync();
    }
  }
  await walk("", 0);
  verifyRoot(tree);
  return tree;
}

/** 读取期间逐段复核目录、文件身份与原文字节。不会调用会修复索引的启动路径。 */
export function readEvidence(tree: RootEvidence, relative: string) {
  const item = tree.files.get(relative);
  requireMigration(item && !item.directory, "unknown");
  const result = openDocumentFile(path.join(tree.root, relative));
  const stamp = result.version.stamp;
  requireMigration(stamp && result.text !== undefined && evidence(stamp.file).stamp === item.stamp);
  item.digest = stamp.digest;
  return result.text;
}

/** 预览票据仅持有证据，不保留转录、清单及配置正文。源端日志可以继续增长。 */
export function signature(tree: RootEvidence, destination: boolean) {
  const versions = [...tree.files].filter(([name]) => destination || top(name) !== "logs")
    .map(([name, item]) => JSON.stringify([name, item.stamp, item.digest])).sort();
  return createHash("sha256").update(
    JSON.stringify([tree.root, tree.parent, tree.identity, tree.contents, tree.existing, versions]),
  ).digest("hex");
}
