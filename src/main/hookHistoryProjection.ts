import { win32 } from "node:path";
import { sanitizeHookOutput, type HookRunInfo, type HookRunOutcome } from "@innocenceharness/plugin-hooks";
import { HOOK_EVENT_IDS } from "../shared/hookSettingsIpc";
import type { HookHistoryFeedback, HookHistoryRow, HookHistorySession } from "../shared/hookHistoryIpc";
import { sessionDisplayLabel } from "./sessionDisplayLabel";
import type { SessionRecord } from "./sessionIndexStore";
import { sessionTurnId } from "./sessionTurnIdentity";

export type HookOwner = Pick<SessionRecord, "id" | "title" | "workspaceRoot" | "createdAt" | "messages">;

function shortName(raw?: string) {
  return typeof raw === "string" && /^[\p{L}\p{N}_][\p{L}\p{N}_.+-]{0,127}$/u.test(raw)
    ? sessionDisplayLabel(raw) : undefined;
}

export function hookSession(chat: HookOwner): HookHistorySession {
  const project = chat.workspaceRoot && win32.isAbsolute(chat.workspaceRoot)
    && sessionDisplayLabel(win32.basename(chat.workspaceRoot));
  return {
    sessionId: chat.id, createdAt: chat.createdAt, title: sessionDisplayLabel(chat.title) ?? chat.id,
    ...(project ? { project } : {}),
  };
}

/** 从回执时实际绑定的助手消息取序号。路由无时间线、同号多义或未绑定时均不猜测。 */
export function receivingTurn(chat: HookOwner, current?: () => string | undefined): number | undefined {
  try {
    const id = current?.();
    if (!id) return;
    let turn = 0, match: number | undefined;
    for (const entry of chat.messages) {
      if (entry.role !== "assistant") continue;
      turn++;
      if (sessionTurnId(entry) !== id) continue;
      if (match !== undefined) return;
      match = turn;
    }
    return match;
  } catch { return; }
}

export function hookDetails(
  info: HookRunInfo, route: string, source: HookHistoryRow["source"], pluginId?: string,
) {
  if (!HOOK_EVENT_IDS.includes(info.event)) return;
  if (!["project", "user", "plugin", "unknown"].includes(source)) source = "unknown";
  const routeId = shortName(route), tool = shortName(info.tool);
  const childId = shortName(info.childId), executable = shortName(info.executable);
  const plugin = source === "plugin" && shortName(pluginId);
  return {
    source, event: info.event, ...(routeId && { routeId }), ...(tool && { tool }),
    ...(childId && { childId }), ...(executable && { executable }), ...(plugin && { plugin }),
    ...(info.hiddenArgs === true && { hiddenArgs: true }),
  };
}

const finished = new Set(["ok", "blocked", "nonzero", "launch", "failed", "timeout", "cancelled", "condition", "denied"]);
const updates = new Set(["pending", "none", "input", "append", "toolResult", "unreported", "noFeed"]);

export function confirmFeedback(
  row: HookHistoryRow, feedback: HookHistoryFeedback, chat: HookOwner, current?: () => string | undefined,
) {
  if (!updates.has(feedback) || row.feedback === feedback ||
      ["input", "append", "toolResult", "noFeed"].includes(row.feedback)) return false;
  row.feedback = feedback;
  if (["input", "append", "toolResult"].includes(feedback)) {
    const turn = receivingTurn(chat, current);
    if (turn) row.turn = turn;
  }
  return true;
}

/** 二次投影只接受限定字段，不信任动态工厂附带的其他属性。 */
export function completeHook(
  row: HookHistoryRow, outcome: HookRunOutcome, chat: HookOwner, current?: () => string | undefined,
) {
  const code = outcome.exitCode;
  const nonzero = Number.isSafeInteger(code) && code !== 0;
  row.status = finished.has(outcome.status) ? outcome.status : "launch";
  if (row.status === "blocked" && (row.event !== "preToolCall" || !nonzero))
    row.status = nonzero ? "nonzero" : "launch";
  if (row.status === "launch" && row.durationMs !== undefined) row.status = "failed";
  if ((nonzero && (row.status === "blocked" || row.status === "nonzero")) || (row.status === "ok" && code === 0))
    row.exitCode = code;
  if (row.event === "sessionStop") row.feedback = "noFeed";
  else confirmFeedback(row, outcome.feedback, chat, current);
  const output = outcome.output;
  if (!output || ["launch", "condition", "denied"].includes(row.status)) return;
  if (typeof output.text !== "string" || output.text.length > 1024) {
    row.output = { text: "[hidden]", hidden: true, truncated: true };
    return;
  }
  const safe = sanitizeHookOutput(output.text);
  row.output = {
    text: safe.text, hidden: safe.hidden || output.hidden === true,
    truncated: safe.truncated || output.truncated === true,
  };
}
