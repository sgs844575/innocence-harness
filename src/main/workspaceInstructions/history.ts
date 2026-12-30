import fs from "node:fs";
import type { Message } from "@innocenceharness/harness-session";
import { decodeTranscript, type DecodedMessage } from "@innocenceharness/harness-electron";
import { bindPromptTurn, promptTurnId } from "../sessionTurnIdentity";
import type { ChatMessage } from "../../shared/ipc";
import type { InstructionView } from "../../shared/workspaceInstructionsIpc";
import { firstInstructionInput, rebindInstructionInput, type InstructionRoute } from "./evidence";

/** 只读会话自己的转录，不经过带修复行为的气泡水合。 */
export async function instructionHistory(
  route: InstructionRoute, file: string | null, started: boolean,
): Promise<InstructionView> {
  const unknown = { state: "unknown" } as const;
  const empty = started && route.routeId === "main" ? unknown : { state: "unstarted" } as const;
  if (!file) return empty;
  try {
    const before = await fs.promises.lstat(file, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) return unknown;
    const handle = await fs.promises.open(file, "r");
    try {
      const info = await handle.stat({ bigint: true });
      if (before.dev !== info.dev || before.ino !== info.ino || info.size > 128n * 1024n * 1024n) return unknown;
      const text = await handle.readFile("utf8");
      const decoded = decodeTranscript(text, { routeMessageTurns: true });
      if (!decoded.validRecords && text.trim()) return unknown;
      const after = await fs.promises.lstat(file, { bigint: true });
      if (after.ino !== info.ino || after.dev !== info.dev || after.ctimeNs !== info.ctimeNs) return unknown;
      const input = firstInstructionInput(decoded, route);
      if (input?.view.state === "unstarted" && !decoded.meta?.forkedFrom) return empty;
      return input?.view ?? unknown;
    } finally { await handle.close(); }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? empty : unknown;
  }
}

function fileState(file: string) {
  const info = fs.lstatSync(file, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n) throw new Error("Invalid transcript");
  return [info.dev, info.ino, info.birthtimeNs, info.size, info.ctimeNs, info.mtimeNs].join("-");
}

function starts(message: Message) {
  return message.role === "user" && message.parts.some(p => p.type === "attachment" || (p.type === "text" && p.text));
}

/** 只恢复保留前缀中对应的第一条真实用户输入。插话和多个回复可属于同一轮次。 */
export function preservedInstructionInput(file: string, meta: { id: string; createdAt: number }) {
  const identity = fileState(file);
  const raw = fs.readFileSync(file);
  if (BigInt(raw.length) !== fs.statSync(file, { bigint: true }).size || fileState(file) !== identity)
    throw new Error("Incomplete transcript");
  const decoded = decodeTranscript(raw.toString("utf8"));
  if (!decoded.validRecords && raw.length) throw new Error("Invalid transcript");
  const input = firstInstructionInput(decoded, {
    sessionId: meta.id, createdAt: meta.createdAt, routeId: "main", taskId: "",
  });
  const original = input && (input.view.state === "actual" || input.view.state === "partial") ? input.message : undefined;
  let before = original ? decoded.history.slice(0, input?.index).filter(starts).length : 0;
  let changed: { prompt: ChatMessage; id: string } | undefined;
  return {
    current: () => fileState(file) === identity,
    commit() {
      if (changed) bindPromptTurn(changed.prompt, changed.id);
    },
    restore(turnId: string, prompt: Message, source?: ChatMessage, replyId?: string): DecodedMessage | undefined {
      if (!original || changed || !starts(prompt) || before-- > 0) return;
      // 实时会话可能保留未写入转录的失败气泡。位置只确定候选，身份必须由真实轮次证实。
      const bound = source && promptTurnId(source);
      if (!source || !(bound || replyId) || (bound && bound !== input?.turnId) || (replyId && replyId !== input?.turnId))
        throw new Error("Input identity changed");
      changed = { prompt: source, id: turnId };
      return rebindInstructionInput(original, turnId);
    },
  };
}
