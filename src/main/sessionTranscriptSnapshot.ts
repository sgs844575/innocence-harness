import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { encodeSessionMeta, encodeTurnV2, type SessionMetaRecord } from "@innocenceharness/harness-electron";
import type { Message } from "@innocenceharness/harness-session";
import type { ChatMessage } from "../shared/ipc";
import { forkSeedMessage } from "./sessionFork";
import { snapshotToolParts } from "../shared/toolPairing";
import { startsUserTurn } from "./sessionRewind";

export type SessionHeader = Omit<SessionMetaRecord, "type" | "at">;
type SnapshotKind = "fork" | "rewind";

/** 与追加式的元数据行共用同一投影，排除时间戳和记录类型。 */
export function metaOf(record: SessionHeader): SessionHeader {
  return {
    id: record.id,
    title: record.title,
    createdAt: record.createdAt,
    ...(record.workspaceRoot ? { workspaceRoot: record.workspaceRoot } : {}),
    ...(record.aux === true ? { aux: true } : {}),
    ...(record.forkedFrom ? { forkedFrom: { ...record.forkedFrom } } : {}),
  };
}

/** 断电可能留下没有换行的尾行。仅在确有残片时补分隔，避免新标题被连带丢弃。 */
export function appendSessionHeader(file: string, meta: SessionHeader): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, "a+", 0o600);
  try {
    const { size } = fs.fstatSync(fd);
    const last = Buffer.alloc(1);
    if (size && fs.readSync(fd, last, 0, 1, size - 1) !== 1) throw new Error("Session history unavailable");
    const prefix = size && last[0] !== 10 ? "\n" : "";
    fs.appendFileSync(fd, prefix + encodeSessionMeta(meta, new Date().toISOString()), "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** 连续回复必须分行，否则一个完成记录会覆盖另一个。分叉仅复制上下文，
 * 不带完成记录，普通历史仍可合并为一条种子行。 */
function* snapshotRows(messages: readonly ChatMessage[], kind: SnapshotKind): Generator<string> {
  let group: Message[] = [];
  let assistant: ChatMessage | undefined;
  let at = "";
  function encode() {
    return encodeTurnV2(`${kind}_${randomUUID()}`, at, group, kind === "rewind" ? assistant?.completion : undefined);
  }
  for (const message of messages) {
    const newPrompt = startsUserTurn(message);
    const nextReply = message.role === "assistant" && assistant !== undefined;
    if (group.length && (nextReply || (newPrompt && kind === "rewind"))) {
      yield encode();
      group = [];
    }
    if (newPrompt) assistant = undefined;
    if (message.role === "assistant") assistant = message;
    at = new Date(message.createdAt).toISOString();
    group.push(kind === "fork" ? forkSeedMessage(message) : {
      role: message.role, parts: snapshotToolParts(message.parts, message.streaming),
    });
  }
  if (group.length) yield encode();
}

/** 头和正文作为一个文件提交。任一步失败都由调用方拒绝本次操作。 */
export function replaceSessionTranscript(
  file: string,
  meta: SessionHeader,
  messages: readonly ChatMessage[],
  kind: SnapshotKind,
): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, encodeSessionMeta(meta, new Date().toISOString()), "utf8");
      for (const row of snapshotRows(messages, kind)) fs.writeFileSync(fd, row, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}
