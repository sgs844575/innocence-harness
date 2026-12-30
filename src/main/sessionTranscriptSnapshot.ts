import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { encodeContextUsage, encodeSessionMeta, encodeTurnV2, type SessionMetaRecord } from "@innocenceharness/harness-electron";
import type { Message } from "@innocenceharness/harness-session";
import type { ChatContextUsageSnapshot, ChatMessage } from "../shared/ipc";
import { forkSeedMessage } from "./sessionFork";
import { snapshotToolParts } from "../shared/toolPairing";
import { startsUserTurn } from "./sessionRewind";
import { belongsToReply, partialReplySource, promptTurnId, sessionTurnId } from "./sessionTurnIdentity";
import { preservedInstructionInput } from "./workspaceInstructions/history";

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

/** 重发保留前缀的原始轮次。分叉使用独立身份且不带原完成记录，避免重复计费。 */
function* snapshotRows(
  messages: readonly ChatMessage[], kind: SnapshotKind, inherited: Map<string, string>,
  preserve?: ReturnType<typeof preservedInstructionInput>,
): Generator<string> {
  let group: Message[] = [];
  let prompt: ChatMessage | undefined;
  const known = new Set(messages.map(sessionTurnId).filter(Boolean));
  let assistant: ChatMessage | undefined;
  let at = "";
  const lastReply = messages.reduce((last, message, index) => message.role === "assistant" ? index : last, -1);
  function encode() {
    const promptId = prompt && promptTurnId(prompt);
    const replyId = assistant && sessionTurnId(assistant);
    const original = assistant ? replyId :
      kind === "rewind" && promptId && !known.has(promptId) ? promptId : undefined;
    if (original) known.add(original);
    const prefix = kind === "rewind" && promptId?.startsWith("fork_") ? "fork" : kind;
    const id = kind === "rewind" && original ? original : `${prefix}_${randomUUID()}`;
    if (kind === "fork" && original) inherited.set(original, id);
    const source = replyId ?? (!promptId && assistant ? partialReplySource(assistant) : undefined);
    const input = preserve?.restore(id, group[0], prompt, source);
    if (input) group[0] = input;
    return encodeTurnV2(id, at, group, kind === "rewind" ? assistant?.completion : undefined);
  }
  for (const [index, message] of messages.entries()) {
    const newPrompt = startsUserTurn(message);
    const nextReply = message.role === "assistant" && assistant !== undefined;
    const inTurn = assistant && belongsToReply(message, assistant);
    const newRound = newPrompt && !inTurn &&
      (kind === "rewind" || (assistant && (sessionTurnId(assistant) || index < lastReply)));
    if (group.length && (nextReply || newRound)) {
      yield encode();
      group = [];
      assistant = undefined;
      prompt = undefined;
    }
    if (!group.length && newPrompt) prompt = message;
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
  contextUsage?: ChatContextUsageSnapshot,
): ReadonlyMap<string, string> {
  const inherited = new Map<string, string>();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  const preserve = kind === "rewind" && messages.length ? preservedInstructionInput(file, meta) : undefined;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, encodeSessionMeta(meta, new Date().toISOString()), "utf8");
      for (const row of snapshotRows(messages, kind, inherited, preserve)) fs.writeFileSync(fd, row, "utf8");
      // 重发只裁剪对话，先前已发生的请求仍计入原会话。分叉从新会话首次请求起算。
      if (kind === "rewind" && contextUsage) {
        fs.writeFileSync(fd, encodeContextUsage(contextUsage, new Date().toISOString()), "utf8");
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (preserve && !preserve.current()) throw new Error("Transcript changed during rewind");
    fs.renameSync(temporary, file);
    preserve?.commit();
    return inherited;
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}
