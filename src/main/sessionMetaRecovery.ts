import fs from "node:fs";
import { decodeTranscript, type SessionMetaRecord } from "@innocenceharness/harness-electron";

const BLOCK_BYTES = 64 * 1024;
const META_TYPE = Buffer.from('"session-meta"');

/** 按字节拼接跨块的完整行，避免截断多字节字符。长消息只保留开头用于识别行类型。 */
function* metadataLines(fd: number): Generator<Buffer | { prefix: string }> {
  const block = Buffer.allocUnsafe(BLOCK_BYTES);
  let pending: Buffer[] | undefined = [];
  let size = 0;
  let prefix = "";
  for (;;) {
    const count = fs.readSync(fd, block, 0, block.length, null);
    if (!count) return; // 文件末尾未换行的残片不参与恢复。
    const bytes = block.subarray(0, count);
    let start = 0;
    while (start < count) {
      const end = bytes.indexOf(10, start);
      if (end === -1) {
        if (pending) {
          const part = bytes.subarray(start);
          // 编码器在行首写 type。超长行只有自描述行才需要继续拼接。
          const crossesBlock = size < BLOCK_BYTES && size + part.length >= BLOCK_BYTES;
          if (crossesBlock) prefix = Buffer.concat([...pending, part], 256).toString("utf8");
          if (crossesBlock && !/^\s*\{\s*"type"\s*:\s*"session-meta"/.test(prefix)) {
            pending = undefined;
          } else {
            pending.push(Buffer.from(part));
            size += part.length;
          }
        }
        break;
      }
      if (pending) {
        const tail = bytes.subarray(start, end);
        const line = pending.length ? Buffer.concat([...pending, tail]) : tail;
        yield line;
      } else {
        yield { prefix };
      }
      pending = [];
      size = 0;
      start = end + 1;
    }
  }
}

export interface TranscriptSummary {
  meta?: SessionMetaRecord;
  activity?: number;
  size: number;
  mtimeMs: number;
}

/** 只读取完整行。扫描出错不得将半份结果用于覆盖已知元数据。 */
export function readTranscriptSummary(file: string, id: string): TranscriptSummary | undefined {
  let fd: number | undefined;
  let latest: SessionMetaRecord | undefined;
  let activity: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const { size, mtimeMs } = fs.fstatSync(fd);
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const line of metadataLines(fd)) {
      if (!Buffer.isBuffer(line)) {
        // 三种轮次编码都将类型和时间放在开头。只在整行已落盘时采纳时间。
        const header = /^\{"at":"([^"]+)","type":"turn-v2",/.exec(line.prefix)
          ?? /^\{"type":"(?:turn-v3|turn-delta)","at":"([^"]+)",/.exec(line.prefix);
        const time = header && Date.parse(header[1]!);
        if (time !== null && Number.isFinite(time)) activity = time;
        continue;
      }
      try {
        if (line.includes(META_TYPE)) {
          const meta = decodeTranscript(decoder.decode(line)).meta;
          if (meta) {
            if (meta.id === id) latest = meta;
            continue;
          }
        }
        const row = JSON.parse(decoder.decode(line));
        if (typeof row?.at !== "string") continue;
        if (!(Array.isArray(row.history) ||
            ((row.type === "turn-v2" || row.type === "turn-v3") && Array.isArray(row.messages)) ||
            (row.type === "turn-delta" && Array.isArray(row.appended)))) continue;
        const time = Date.parse(row.at);
        if (Number.isFinite(time)) activity = time;
      } catch {
        // 损坏的编码或内容不影响后续自描述行。
      }
    }
    const end = fs.fstatSync(fd);
    if (end.size !== size || end.mtimeMs !== mtimeMs) return undefined;
    return { meta: latest, activity, size, mtimeMs };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function readSessionMetaForRebuild(file: string, id: string): SessionMetaRecord | undefined {
  return readTranscriptSummary(file, id)?.meta;
}
