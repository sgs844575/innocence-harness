import { createHash, randomUUID } from "node:crypto";
import fs, { type BigIntStats } from "node:fs";
import path from "node:path";

export const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;
const stat = (entry: string) => fs.lstatSync(entry, { bigint: true, throwIfNoEntry: false });

/** 替换可能已经发生，旧的内存快照不能继续参与写入和调度。 */
export class DocumentPublicationUnknown extends Error {
  constructor() { super("Document write could not be verified"); }
}

interface Stamp {
  file: BigIntStats;
  digest: string;
}

export interface DocumentVersion {
  directories: BigIntStats[];
  stamp?: Stamp;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Document file unavailable");
}

function sameFile(left: BigIntStats, right: BigIntStats) {
  return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;
}

function unchanged(before: BigIntStats, after: BigIntStats) {
  return after.isFile() && after.nlink === 1n && sameFile(before, after) && before.size === after.size &&
    before.ctimeNs === after.ctimeNs && before.mtimeNs === after.mtimeNs;
}

/** 路径逐段核验。首次保存可以补齐缺失的目录，但不能接受原有目录被替换或改为链接。 */
function parents(file: string, expected: BigIntStats[] = []): BigIntStats[] {
  const directory = path.dirname(file);
  const root = path.parse(directory).root;
  const names = path.relative(root, directory).split(path.sep).filter(Boolean);
  const chain: BigIntStats[] = [];
  let current = root;
  for (const part of ["", ...names]) {
    if (part) current = path.join(current, part);
    const entry = stat(current);
    if (!entry) break;
    check(entry.isDirectory() && !entry.isSymbolicLink());
    const previous = expected[chain.length];
    if (previous) check(sameFile(previous, entry));
    chain.push(entry);
  }
  check(chain.length >= expected.length);
  return chain;
}

/** 核对版本时分块计算实际字节摘要，只有首次打开需要完整内容。 */
function read(file: string, expected: BigIntStats[], decode = false): { version: DocumentVersion; text?: string } {
  const directories = parents(file, expected);
  const original = stat(file);
  if (!original) return { version: { directories } };
  check(original.isFile() && original.nlink === 1n && original.size <= BigInt(MAX_DOCUMENT_BYTES));
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    check(unchanged(original, fs.fstatSync(fd, { bigint: true })));
    const size = Number(original.size);
    const buffer = Buffer.alloc(decode ? size : Math.min(size, 64 * 1024));
    const hash = createHash("sha256");
    for (let offset = 0; offset < size;) {
      const start = decode ? offset : 0;
      const count = fs.readSync(fd, buffer, start, Math.min(buffer.length, size - offset), offset);
      check(count > 0);
      hash.update(buffer.subarray(start, start + count));
      offset += count;
    }
    check(unchanged(original, fs.fstatSync(fd, { bigint: true })));
    parents(file, directories);
    check(unchanged(original, fs.lstatSync(file, { bigint: true })));
    return {
      version: { directories, stamp: { file: original, digest: hash.digest("hex") } },
      ...(decode && { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer) }),
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function openDocumentFile(file: string) {
  return read(file, [], true);
}

export function documentDirectoryAvailable(file: string): boolean {
  const directory = stat(path.dirname(file));
  check(!directory?.isSymbolicLink());
  return directory?.isDirectory() === true;
}

function verifyCurrent(file: string, directories: BigIntStats[], expected?: Stamp) {
  const { stamp } = read(file, directories).version;
  if (!expected) {
    check(!stamp);
    return;
  }
  check(stamp && sameFile(stamp.file, expected.file) && stamp.digest === expected.digest);
  check(stamp.file.mode & 0o222n);
  fs.accessSync(file, fs.constants.W_OK);
}

/** 单实例宿主内同步提交。写稳临时文件后再次核实原件，只有回读相符才发布新内存版本。 */
export function replaceDocumentFile(
  file: string, previous: DocumentVersion, text: string, current?: () => boolean,
): DocumentVersion {
  check(Buffer.byteLength(text) <= MAX_DOCUMENT_BYTES);
  const digest = createHash("sha256").update(text, "utf8").digest("hex");
  parents(file, previous.directories);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const directories = parents(file, previous.directories);
  const temporary = file + "." + randomUUID() + ".tmp";
  const fd = fs.openSync(temporary, "wx", 0o600);
  let created: BigIntStats | undefined;
  let publishing = false;
  try {
    try {
      created = fs.fstatSync(fd, { bigint: true });
      fs.writeFileSync(fd, text, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    const prepared = read(temporary, directories).version.stamp;
    check(prepared && sameFile(created, prepared.file) && prepared.digest === digest);
    verifyCurrent(file, directories, previous.stamp);
    if (current) check(current());
    check(unchanged(prepared.file, fs.lstatSync(temporary, { bigint: true })));
    publishing = true;
    try {
      fs.renameSync(temporary, file);
    } catch (error) {
      // 若回执丢失，仅在临时名消失且目标确为本次写入的文件时认定成功。
      const remaining = stat(temporary);
      if (remaining && sameFile(created, remaining)) {
        publishing = false;
        throw error;
      }
    }
    const published = read(file, directories).version;
    const target = published.stamp;
    check(target && target.file.dev === created.dev && target.file.ino === created.ino && target.digest === digest);
    return published;
  } catch (error) {
    try {
      parents(file, directories);
      const remaining = stat(temporary);
      if (created && remaining?.isFile() && remaining.nlink === 1n && sameFile(created, remaining)) fs.unlinkSync(temporary);
    } catch { /* 无法确认归属时保留现场。 */ }
    if (publishing) throw new DocumentPublicationUnknown();
    throw error;
  }
}

/** 目录链允许首次创建的缺失后缀。已有文档的文件身份与原文必须同时吻合。 */
export function sameDocumentVersion(before: DocumentVersion, after: DocumentVersion): boolean {
  if (before.directories.some((entry, i) => !after.directories[i] || !sameFile(entry, after.directories[i]!))) return false;
  if (!before.stamp || !after.stamp) return !before.stamp && !after.stamp;
  return before.stamp.digest === after.stamp.digest && unchanged(before.stamp.file, after.stamp.file);
}

/** 仅撤销本次已经确认发布且未再变化的文件。 */
export function removeDocumentFile(file: string, expected: DocumentVersion) {
  check(expected.stamp && sameDocumentVersion(expected, read(file, expected.directories).version));
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (stat(file)) throw error;
  }
  check(!stat(file));
}
