import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isUint8Array } from "node:util/types";
import type { InstructionCandidate, InstructionOverride } from "./inspection";
import { fileStamp, identity, missing, unchanged, type Location } from "./locations";

export const INSTRUCTION_FILE_CANDIDATES = Object.freeze(["AGENTS.md", "agents.md", "AGENT.md", "agent.md"] as const);
export const INSTRUCTION_MAX_BYTES = 100 * 1024;
const MAX_READ = 1024 * 1024;
const READ_CHUNK = 64 * 1024;

export interface InstructionFile {
  fileName: string;
  content: string;
  ignored: readonly string[];
}

interface Entry {
  name: string;
  reason?: "unsafe" | "notFile" | "denied" | "missing";
  info?: BigIntStats;
  actual?: string;
  virtual?: Uint8Array;
}

async function entry({ directory, real }: Location, name: string): Promise<Entry> {
  const file = path.join(directory, name);
  try {
    const info = await fs.lstat(file, { bigint: true });
    if (info.isSymbolicLink()) return { name, info, reason: "unsafe" };
    if (!info.isFile()) return { name, info, reason: "notFile" };
    if (info.nlink !== 1n || info.size > BigInt(Number.MAX_SAFE_INTEGER)) return { name, info, reason: "unsafe" };
    if ((info.mode & 0o444n) === 0n) return { name, info, reason: "denied" };
    // 文件句柄仍需独立核实。大小写无法证明时，旧并存说明沿用少报的约定。
    const resolved = await fs.realpath(file).catch(() => undefined);
    if (resolved && (path.relative(real, path.dirname(resolved)) ||
        path.basename(resolved).toLowerCase() !== name.toLowerCase())) {
      return { name, info, reason: "unsafe" };
    }
    return { name, info, actual: resolved && path.basename(resolved) };
  } catch (error) {
    return { name, reason: missing(error) ? "missing" : "denied" };
  }
}

export function copyOverride({ fileName, content }: InstructionOverride): InstructionOverride {
  if (typeof fileName !== "string" || !/^agents?\.md$/i.test(fileName) ||
      !isUint8Array(content) || content.byteLength > MAX_READ) throw new Error("Invalid instruction preview target.");
  return { fileName, content: Buffer.from(content) };
}

function simulate(entries: Entry[], override: InstructionOverride) {
  const { fileName, content } = override;
  const exact = entries.find((item) => item.actual === fileName) ?? entries.find((item) => item.name === fileName)
    ?? entries.find((item) => process.platform === "win32" && item.reason === "missing" &&
      item.name.toLowerCase() === fileName.toLowerCase());
  if (!exact || (exact.reason && exact.reason !== "missing")) throw new Error("Invalid instruction preview target.");
  const actual = exact.actual ?? fileName;
  // 替换首次命中项后，其他大小写别名仍以原文件身份为准。
  const original = exact.info;
  // 只有纯预演的新文件没有实体可比较，此时采用本机的默认行为。
  const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
  for (const candidate of entries) {
    const alias = candidate.name.toLowerCase() === fileName.toLowerCase() &&
      (original && candidate.info ? identity(original) === identity(candidate.info)
        : !original && candidate.reason === "missing" && caseInsensitive);
    if (candidate === exact || alias) {
      candidate.virtual = content;
      candidate.actual = actual;
      candidate.info = undefined;
      candidate.reason = undefined;
    }
  }
}

async function read(location: Location, candidate: Entry, signal?: AbortSignal): Promise<Uint8Array | undefined> {
  if (candidate.virtual) return candidate.virtual;
  const { info, name } = candidate;
  if (!info || !await unchanged(location)) return;
  const file = path.join(location.directory, name);
  const matches = (item: BigIntStats) => item.isFile() && item.nlink === 1n && fileStamp(info) === fileStamp(item);
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!matches(await handle.stat({ bigint: true })) || !await unchanged(location)) return;
    // 最多核实 1 MiB。更大文件的正文最多只用前 100 KiB，其余部分按文件身份与修改属性监测。
    const bytes = Buffer.alloc(Math.min(MAX_READ, Number(info.size)));
    for (let offset = 0; offset < bytes.length;) {
      signal?.throwIfAborted();
      const length = Math.min(READ_CHUNK, bytes.length - offset);
      const { bytesRead } = await handle.read(bytes, offset, length, offset);
      if (!bytesRead) return;
      offset += bytesRead;
    }
    if (matches(await handle.stat({ bigint: true })) && await unchanged(location) &&
        matches(await fs.lstat(file, { bigint: true }))) return bytes;
  } finally {
    await handle.close();
  }
}

function decode(data: Uint8Array, partial: boolean): string | undefined {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data, { stream: partial });
    // 与导入校验一致，禁止控制序列或隐藏文字方向的字符。
    if (!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(text)) return text;
  } catch { /* 非法编码不转换成替换字符。 */ }
}

export async function inspectCandidates(location: Location, override?: InstructionOverride, signal?: AbortSignal) {
  const candidates: InstructionCandidate[] = [];
  const evidence: unknown[] = [];
  const seen = new Set<string>();
  const ignored: string[] = [];
  let selected: { name: string; actual?: string; bytes: number; content: string } | undefined;
  const entries = await Promise.all(INSTRUCTION_FILE_CANDIDATES.map((name) => entry(location, name)));
  if (override) simulate(entries, override);
  for (const item of entries) {
    signal?.throwIfAborted();
    const { name, info, actual, virtual } = item;
    const stamp = info ? fileStamp(info) : virtual ? "override" : undefined;
    evidence.push([name, stamp, actual]);
    if (item.reason) {
      candidates.push({ name, reason: item.reason });
      continue;
    }
    const id = info ? identity(info) : "override";
    if (seen.has(id)) {
      candidates.push({ name, reason: "alias" });
      continue;
    }
    seen.add(id);
    const bytes = info ? Number(info.size) : virtual!.byteLength;
    let data;
    try {
      data = await read(location, item, signal);
    } catch {
      signal?.throwIfAborted();
      candidates.push({ name, reason: "denied" });
      continue;
    }
    if (!data) {
      candidates.push({ name, reason: "unsafe" });
      continue;
    }
    evidence.push(createHash("sha256").update(data).digest("hex"));
    const partial = data.length < bytes;
    const content = decode(data, partial);
    if (content === undefined) candidates.push({ name, bytes, reason: "binary" });
    else if (!content.trim()) candidates.push({ name, bytes, reason: partial ? "denied" : "blank" });
    else if (!selected) {
      selected = { name, actual, bytes, content };
      candidates.push({ name, bytes, reason: "selected" });
    } else {
      candidates.push({ name, bytes, reason: "lower" });
      if (actual && selected.actual) ignored.push(name);
    }
  }
  return { selected, ignored, candidates, evidence };
}
