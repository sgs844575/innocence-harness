import fs from "node:fs";
import { decodeTranscript, type SessionMetaRecord } from "@innocenceharness/harness-electron";

const BLOCK_BYTES = 64 * 1024;
const META_TYPE = Buffer.from('"session-meta"');

/** 按字节拼接跨块的完整行，避免截断多字节字符。长消息只保留开头用于识别行类型。 */
function* metadataLines(fd: number): Generator<Buffer> {
  const block = Buffer.allocUnsafe(BLOCK_BYTES);
  let pending: Buffer[] | undefined = [];
  let size = 0;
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
          if (crossesBlock && !/^\s*\{\s*"type"\s*:\s*"session-meta"/.test(Buffer.concat([...pending, part], 256).toString("utf8"))) {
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
        if (line.includes(META_TYPE)) yield line;
      }
      pending = [];
      size = 0;
      start = end + 1;
    }
  }
}

/** 仅缺失索引项时查找最后一条有效自描述行。旧分叉和重发可能将它写在长正文后。 */
export function readSessionMetaForRebuild(file: string, id: string): SessionMetaRecord | undefined {
  let fd: number | undefined;
  let latest: SessionMetaRecord | undefined;
  try {
    fd = fs.openSync(file, "r");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    for (const line of metadataLines(fd)) {
      try {
        const meta = decodeTranscript(decoder.decode(line)).meta;
        if (meta?.id === id) latest = meta;
      } catch {
        // 损坏的编码或内容不影响后续自描述行。
      }
    }
  } catch {
    // 扫描期间文件可能已不可读，保留已恢复的记录。
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return latest;
}
