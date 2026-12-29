import path from "node:path";
import { decodeTranscript } from "@innocenceharness/harness-electron";
import { readTurnReviewBytes, sha256Bytes } from "@innocenceharness/task-workspace";
import type { ApprovalDraft } from "./pendingInputStore";
import { getSessionTranscriptPath } from "./sessions";

export function approvalDigest(value: unknown): string {
  return sha256Bytes(Buffer.from(JSON.stringify(value), "utf8"));
}

type RecordSource = ApprovalDraft & { suspended?: true };

async function readTranscript(dataRoot: string, sessionId: string) {
  try {
    const file = getSessionTranscriptPath(sessionId);
    if (!file || path.basename(file) !== sessionId + ".jsonl") return null;
    const name = path.relative(dataRoot, file).split(path.sep).join("/");
    if (!name.startsWith("sessions/")) return null;
    const bytes = await readTurnReviewBytes(dataRoot, name);
    if (!bytes) return null;
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const decoded = decodeTranscript(raw);
    if (decoded.meta?.id !== sessionId || decoded.validRecords !== raw.split("\n").filter((line) => line.trim()).length) return null;
    return decoded;
  } catch {
    return null;
  }
}

/** 同一清单最多解码一次。核对、批准、替换则各自读取最新转录，禁止跨操作缓存。 */
export function approvalListReader(dataRoot: string, sessionId: string) {
  let transcript: ReturnType<typeof readTranscript> | undefined;
  return async (record: RecordSource) => {
    transcript ??= readTranscript(dataRoot, sessionId);
    return originalCall(await transcript, record);
  };
}

export async function readApprovalCall(dataRoot: string, record: RecordSource) {
  return originalCall(await readTranscript(dataRoot, record.sessionId), record);
}

/** 只认解码器归入原轮的唯一执行编号。模型给出的调用编号可能在同批或其他轮复用。 */
function originalCall(decoded: Awaited<ReturnType<typeof readTranscript>>, record: RecordSource) {
  try {
    if (decoded?.meta?.id !== record.sessionId || decoded.meta.createdAt !== record.sessionCreatedAt) return null;
    if (!decoded.meta.workspaceRoot || path.normalize(decoded.meta.workspaceRoot) !== record.workspaceRoot) return null;
    let args: Record<string, unknown> | null = null;
    let interrupted = false;
    for (const [index, message] of decoded.history.entries()) {
      for (const part of message.parts) {
        if (part.type !== "toolCall" && part.type !== "toolResult") continue;
        const turnId = decoded.mainMessageTurns.get(index);
        const id = part.type === "toolCall" ? part.id : part.toolCallId;
        if (part.invocationId !== record.invocationId) {
          if (!part.invocationId && turnId === record.turnId && approvalDigest(id) === record.callDigest) return null;
          continue;
        }
        if (turnId !== record.turnId || approvalDigest(id) !== record.callDigest) return null;
        if (part.type === "toolCall") {
          if (args || message.role !== "assistant" || part.toolName !== record.tool ||
              approvalDigest(part.args) !== record.argsDigest) return null;
          args = part.args;
        } else {
          // 只有宿主在解锁原等待请求前已持久挂起，才能区分关机清理和已有工具结果。
          if (!args || message.role !== "user" || !record.suspended || interrupted || part.isError !== true) return null;
          interrupted = true;
        }
      }
    }
    return args;
  } catch {
    return null;
  }
}
