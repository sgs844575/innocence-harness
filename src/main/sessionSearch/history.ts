import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { MAX_ATTACHMENT_BYTES } from "@innocenceharness/attachment-runtime";
import { decodeTranscript } from "@innocenceharness/harness-electron";
import { isContentRef } from "@innocenceharness/harness-session";
import { checkedFilePath } from "@innocenceharness/secure-storage-node";
import type { AttachmentPart, ChatMessage, ContentRef } from "../../shared/ipc";
import { appDataRoot } from "../appDataRoot";
import { attachmentStore } from "../attachments";
import { projectSessionHistory } from "../sessionHydration";
import { getSessionTranscriptPath, type SessionRecord } from "../sessions";

const transcriptLimit = 128 * 1024 * 1024;
const unavailable = () => new Error("Search source unavailable");
const decode = (data: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(data);

export interface Snapshot<T> {
  data: T;
  partial?: boolean;
  current(): Promise<boolean>;
}

function stamp(info: BigIntStats) {
  if (!info.isFile() || info.nlink !== 1n) throw unavailable();
  return [info.dev, info.ino, info.birthtimeNs, info.mtimeNs, info.ctimeNs, info.size].join(":");
}

/** 限定在正式存储根中。固定最初长度逐块读，追加、换件或取消时不发布半份结果。 */
async function readSource(file: string, max: number, signal: AbortSignal): Promise<Snapshot<Buffer>> {
  const root = appDataRoot();
  const relative = path.relative(root, file).split(path.sep).join("/");
  const resolve = () => checkedFilePath(root, relative);
  const before = await lstat(await resolve(), { bigint: true });
  const original = stamp(before);
  if (before.size > BigInt(max)) throw unavailable();
  signal.throwIfAborted();
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const current = async () => root === appDataRoot() && original === stamp(await lstat(await resolve(), { bigint: true }));
  try {
    if (stamp(await handle.stat({ bigint: true })) !== original) throw unavailable();
    const data = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < data.length;) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(data, offset, Math.min(512 * 1024, data.length - offset), offset);
      if (!bytesRead) throw unavailable();
      offset += bytesRead;
    }
    if (!await current()) throw unavailable();
    signal.throwIfAborted();
    return { data, current };
  } finally { await handle.close(); }
}

/** 只读主转录，不调用会移动损坏文件、补写头部或重建索引的 listMessages。 */
export async function readHistory(record: SessionRecord, signal: AbortSignal): Promise<Snapshot<ChatMessage[]>> {
  if (record.messagesLoaded) {
    const data = record.messages;
    return { data, current: async () => data === record.messages };
  }
  const file = getSessionTranscriptPath(record.id);
  if (!file && !record.messageCount && !record.file) return { data: [], current: async () => true };
  if (!file || path.basename(file) !== record.id + ".jsonl") throw unavailable();
  const { data, current } = await readSource(file, transcriptLimit, signal);
  const raw = decode(data);
  const decoded = decodeTranscript(raw, { includeUsageOnlyReplies: true });
  const meta = decoded.meta;
  if (meta && (meta.id !== record.id || meta.createdAt !== record.createdAt || meta.aux ||
      meta.title !== record.title || (meta.workspaceRoot ?? "") !== (record.workspaceRoot ?? ""))) throw unavailable();
  if ((!decoded.validRecords && (raw.trim() || record.messageCount)) ||
      (record.verified && (data.length < record.verified.size || !meta))) throw unavailable();
  const partial = raw.split("\n").filter((line) => line.trim()).length > decoded.validRecords;
  if (partial && !decoded.history.length) throw unavailable();
  return { data: projectSessionHistory(decoded, record.createdAt), current, partial };
}

/** 摘录仅来自同一条消息保存的文字表示。先核对来源在位，再核对内容寻址和字节数。 */
export async function readAttachment(
  part: AttachmentPart, ref: ContentRef, signal: AbortSignal,
): Promise<Snapshot<string>> {
  if (!isContentRef(part.source) || !isContentRef(ref) || !Number.isSafeInteger(ref.byteLength) ||
      ref.byteLength > MAX_ATTACHMENT_BYTES || !ref.mediaType.startsWith("text/")) throw unavailable();
  const store = attachmentStore();
  const sourcePresent = () => store.has(part.source.key);
  if (!await sourcePresent()) throw unavailable();
  const { data, current } = await readSource(store.objectPath(ref.key), ref.byteLength, signal);
  if (data.length !== ref.byteLength || "sha256:" + createHash("sha256").update(data).digest("hex") !== ref.key)
    throw unavailable();
  return { data: decode(data), current: async () => await sourcePresent() && await current() };
}
