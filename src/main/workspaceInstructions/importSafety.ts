import { isUtf8 } from "node:buffer";
import { lstatSync, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { instructionPath } from "./scope";
import { isGitInternal } from "@innocenceharness/task-core";
import { readTurnReviewBytes, sha256Bytes, TurnReviewReadError } from "@innocenceharness/task-workspace";
import { capturePath } from "../turnReviewCapturePaths";
import { writableIdentity } from "../turnRestoreFiles";
import type { InstructionImportError, InstructionImportTarget } from "./importContract";

export const FILE_LIMIT = 256 * 1024;
export const RESULT_LIMIT = 2 * FILE_LIMIT + 2;

export class ImportFault extends Error {
  constructor(readonly reason: InstructionImportError) { super(reason); }
}
export function check(value: unknown, reason: InstructionImportError): asserts value {
  if (!value) throw new ImportFault(reason);
}

export function active(target: InstructionImportTarget): boolean {
  try { return !target.signal.aborted && target.active() === true; } catch { return false; }
}
export async function verify(target: InstructionImportTarget) {
  check(active(target), "expired");
  try { check(await target.verify() === true && active(target), "expired"); }
  catch { throw new ImportFault("expired"); }
}

const invalidText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;
const invalidSegment = /[:\\\t\r\n]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const privateDirectory = /^(?:private|secrets?|credentials?|auth|keys?|sessions?|logs?|history|cookies?|appdata)$/i;
const credentialRoot = /^(?:\.ssh|\.gnupg|\.aws|\.kube|\.netrc|\.password-store)$/i;

function within(root: string, file: string) {
  const relative = path.relative(root, file);
  return relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function protectedRoots(target: InstructionImportTarget) {
  const roots = new Set<string>();
  for (const dir of target.excludedRoots ?? []) {
    check(path.isAbsolute(dir), "unsafeTarget");
    roots.add(path.resolve(instructionPath(dir)));
    try { roots.add(await fs.realpath(dir)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return [...roots];
}

function absolute(input: string, reason: InstructionImportError) {
  check(path.isAbsolute(input) && !invalidText.test(input) && !isGitInternal(input), reason);
  const base = path.parse(input).root;
  check(!/^[/\\]{2}/.test(base) && !input.slice(base.length).split(/[/\\]/)
    .some(part => !part || invalidSegment.test(part)), reason);
  return path.resolve(input);
}

/** 本地与原生选择共用文本来源边界。原生选择的外部路径只对应单个文件。 */
export function sourcePath({ root, realRoot, excluded }: Destination, input: string, directory = false) {
  const source = absolute(input, "outsideFile");
  const inside = within(root, source) || within(realRoot, source);
  const base = inside ? (within(root, source) ? root : realRoot) : path.parse(source).root;
  const actual = inside ? path.join(realRoot, path.relative(base, source)) : source;
  for (const dir of excluded) {
    // 暂存会话与任务可能就在数据根的子目录。授权仅限其自身起点，不能扩展到同根其他路径。
    if (within(dir, source)) check(inside && path.relative(dir, base) && within(dir, base), "outsideFile");
    if (within(dir, actual)) check(inside && path.relative(dir, realRoot) && within(dir, realRoot), "outsideFile");
  }
  let name: string;
  try { name = capturePath(base, source); } catch { throw new ImportFault("outsideFile"); }
  if (inside) {
    const parts = name.split("/");
    check(!(directory ? parts : parts.slice(0, -1)).some(part => privateDirectory.test(part)), "outsideFile");
  }
  return { source, name, inside };
}

function nodeId(info: BigIntStats) {
  return [info.dev, info.ino, info.birthtimeNs].join(":");
}

/** 核对每级实体，不能只比较解析后的路径。写入器在本级创建临时文件，目录时间会变化。 */
export async function directoryId(folder: string): Promise<string> {
  const start = path.parse(folder).root;
  let dir = start;
  const ids: string[] = [];
  for (const part of path.relative(start, folder).split(path.sep)) {
    dir = path.join(dir, part);
    const stat = await fs.lstat(dir, { bigint: true });
    check(stat.isDirectory() && !stat.isSymbolicLink(), "symlink");
    ids.push(nodeId(stat));
  }
  let real = await fs.realpath(folder);
  check(!real.split(path.sep).some(part => credentialRoot.test(part)), "symlink");
  if (path.relative(folder, real)) {
    // 系统临时目录可能使用短文件名，须证明每一级仍对应原始节点。
    for (let i = ids.length - 1; i >= 0; i--) {
      const stat = await fs.lstat(real, { bigint: true });
      check(stat.isDirectory() && !stat.isSymbolicLink() && nodeId(stat) === ids[i], "symlink");
      real = path.dirname(real);
    }
    check(path.dirname(real) === real, "symlink");
  }
  return ids.join("/");
}

export interface PlainFile {
  directory: string;
  identity: string;
  hash: string;
  bytes: Buffer;
}

function fileId(info: BigIntStats) {
  check(info.isFile() && info.nlink === 1n && !info.isSymbolicLink(), "symlink");
  check((info.mode & 0o444n) !== 0n, "unavailable");
  return [nodeId(info), info.size, info.mode, info.mtimeNs, info.ctimeNs].join(":");
}

/** 仅正向落盘前守住异步复核之后的间隙。只取文件及直接父目录元数据，不同步读正文。 */
export function sameNodeAtWrite(location: string, directory: string, file: PlainFile | null) {
  try {
    const parent = lstatSync(path.dirname(location), { bigint: true });
    if (!parent.isDirectory() || nodeId(parent) !== directory.split("/").at(-1)) return false;
    const info = lstatSync(location, { bigint: true, throwIfNoEntry: false });
    return file ? !!info && fileId(info) === file.identity : !info;
  } catch { return false; }
}

async function plainFile(location: string, directory: string, dest?: Destination): Promise<PlainFile> {
  const parent = path.dirname(location);
  const id = fileId(await fs.lstat(location, { bigint: true }));
  const real = await fs.realpath(location);
  check(!path.relative(path.join(await fs.realpath(parent), path.basename(location)), real), "symlink");
  if (dest) {
    check(path.relative(path.join(dest.realRoot, dest.name), real), "same");
    sourcePath(dest, real);
  }
  const bytes = await readTurnReviewBytes(parent, path.basename(location), FILE_LIMIT);
  check(bytes && id === fileId(await fs.lstat(location, { bigint: true })) &&
    directory === await directoryId(parent), "sourceChanged");
  check(isUtf8(bytes) && !invalidText.test(bytes.toString("utf8")), "binary");
  check(bytes.toString("utf8").trim(), "emptyFile");
  return { directory, identity: id, hash: sha256Bytes(bytes), bytes };
}

export async function readSource(source: string, dest: Destination): Promise<PlainFile> {
  try {
    return await plainFile(source, await directoryId(path.dirname(source)), dest);
  } catch (error) {
    if (error instanceof ImportFault) throw error;
    if (error instanceof TurnReviewReadError && error.issue === "limit") throw new ImportFault("incomplete");
    throw new ImportFault("unavailable");
  }
}

export interface Destination {
  root: string;
  realRoot: string;
  excluded: string[];
  directory: string;
  name: string;
  file: PlainFile | null;
}

export async function destination(target: InstructionImportTarget): Promise<Destination> {
  const { report } = target.snapshot;
  const { root } = target;
  const first = report.layers[0];
  check(first && report.boundary !== "restricted" && first.directory === root && report.root === root &&
    absolute(root, "unsafeTarget") === root && path.dirname(root) !== root && path.relative(root, instructionPath(os.homedir())), "unsafeTarget");
  const selected = first.candidates.filter(entry => entry.reason === "selected");
  const name = first.fileName ?? "AGENTS.md";
  check(/^agents?\.md$/i.test(name) && first.candidates.length === 4, "unsafeTarget");
  if (first.fileName) {
    check(selected.length === 1 && selected[0].name.toLowerCase() === name.toLowerCase() &&
      (first.state === "included" || first.state === "truncated") &&
      first.candidates.every(entry => ["selected", "blank", "missing", "lower", "alias"].includes(entry.reason)), "unsafeTarget");
  } else {
    check(first.state === "empty" && first.candidates.every(entry => entry.reason === "missing"), "unsafeTarget");
  }
  try {
    const directory = await directoryId(root);
    const real = await fs.realpath(root);
    check(path.relative(real, instructionPath(os.homedir())) && !/^(?:\.innocence|appdata)$/i.test(path.basename(real)), "unsafeTarget");
    const excluded = await protectedRoots(target);
    check(excluded.every(dir => path.relative(dir, real) && path.relative(dir, root)), "unsafeTarget");
    const absoluteFile = path.join(root, name);
    if (!first.fileName) {
      const absent = await fs.lstat(absoluteFile).then(() => false,
        error => (error as NodeJS.ErrnoException).code === "ENOENT");
      check(absent, "unsafeTarget");
    }
    const file = first.fileName ? await plainFile(absoluteFile, directory) : null;
    check((file?.bytes.length ?? 0) === first.bytes, "unsafeTarget");
    const writable = await writableIdentity(root, { path: name, afterHash: file?.hash ?? null }).catch(() => undefined);
    check(writable, "readOnly");
    return { root, realRoot: real, directory, name, file, excluded };
  } catch (error) {
    if (error instanceof ImportFault && error.reason === "readOnly") throw error;
    throw new ImportFault("unsafeTarget");
  }
}
