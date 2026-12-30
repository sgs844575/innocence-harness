// Runtime UI-bridge hooks (split out of harnessGlue by responsibility): the
// HarnessRuntime hook bundle that mirrors agent events into the session
// store and the renderer (deltas, structured tool parts, thinking,
// completion, errors) plus the permission-ask bridge that surfaces an ask as
// a renderer dialog (questionAutoContinue 开启时带 5 分钟自动拒绝兜底，
// 关闭时一直等待用户回答).
import { randomUUID } from "node:crypto";
import type { BrowserWindow } from "electron";
import type { RuntimeHooks } from "@innocenceharness/harness-electron";
import { validToolOutcome } from "@innocenceharness/harness-session";
import { validToolId } from "../shared/toolIdentity";
import {
  IPC,
  appendText,
  type ChatCompletionMetadata,
  type ChatContextUsageEvent,
  type ChatContextUsageSnapshot,
  type ChatPermissionEvent,
  type ChatToolEvent,
  type PermissionPrecheck,
} from "../shared/ipc";
import * as sessions from "./sessions";
import { appendObservedReplyDelta, markObservedReplyCompleted, markObservedReplyError } from "./automationReplyObserver";
import { getMainWindow } from "./appWindow";
import { logger } from "./logger";
import { ruleTarget, type PendingPermissionRegistry } from "./permissionActions";
import { awaitApproval, type ApprovalLifecycle } from "./approvalLifecycle";
import { appendSubagentHistoryEvent } from "./subagentHistoryStore";
import { createSubagentPrechecks } from "./subagentPrecheck";
import { createToolPermissionReceipts } from "./toolPermissionReceipts";
import type { PendingRequestsHost } from "./pendingRequestsHost";
export type { PendingPermission, PendingPermissionRegistry } from "./permissionActions";
export { cancelPendingAsks, shutdownPendingAsks } from "./approvalLifecycle";
import type { DesktopNotifyKind } from "./desktopNotify";

/** 回合事件桌面通知口（harnessGlue 注入；完成/失败/权限请求三类）。 */
export type TurnEventNotify = (
  kind: DesktopNotifyKind,
  sessionId: string,
  options?: { aborted?: boolean },
) => void;

/** questionAutoContinue 开启时：提问 5 分钟未答自动按拒绝落定（自动继续）。 */
export const QUESTION_AUTO_CONTINUE_TIMEOUT_MS = 5 * 60 * 1000;

function send(channel: string, payload: unknown): void {
  const win: BrowserWindow | undefined = getMainWindow() ?? undefined;
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

/**
 * Builds the runtime hook bundle. `pendingAsks` is the shared ask registry
 * the host's respondPermission port resolves through (see harnessGlue).
 * `notifyTurnEvent`（可选）是桌面通知口：回合完成/失败与权限请求在同一事
 * 件流上顺带触发，不另起监听。`questionAutoContinue`（可选）现读设置快照：
 * 返回 true 时提问挂 5 分钟自动拒绝定时器，否则提问无超时（一直等待）。
 */
export function createRuntimeHooks(
  pendingAsks: PendingPermissionRegistry,
  notifyTurnEvent?: TurnEventNotify,
  questionAutoContinue?: () => boolean,
  permissionRoot?: (sessionId: string) => string | undefined,
  provisional?: (sessionId: string, messageId: string) => boolean,
  lifecycle?: ApprovalLifecycle,
  requests?: PendingRequestsHost,
): RuntimeHooks {
  const receipts = createToolPermissionReceipts();
  const children = createSubagentPrechecks();
  return {
    onSubagentLifecycle: (event, canCancel) => {
      requests?.origins.child(event);
      // 归档和实时流共享同一个边界。流式增量不落盘，不产生额外标识。
      const recorded = event.delta === undefined && event.thinkingDelta === undefined
        ? { ...event, recordId: randomUUID() } : event;
      appendSubagentHistoryEvent(sessions.sessionSubagentHistoryFile(event.parentSessionId), recorded, Date.now());
      const live = children.live(recorded);
      send(IPC.subagentLifecycle, event.status === "started" || event.resumed
        ? { ...live, canCancel: canCancel === true }
        : live);
    },
    onPermission: (sessionId, messageId, event) => {
      requests?.origins.record(sessionId, messageId, event);
      const { id, origin, resolution, invocationId, toolName } = event;
      // 子代理工具结果走独立的生命周期通道，不能按同名调用关联到父会话。
      if (origin?.kind === "subagent") {
        if (resolution.precheck) children.decided(sessionId, origin.childId, invocationId, toolName, resolution.precheck);
        return;
      }
      const source = resolution.source === "project"
        ? resolution.decision === "allow" ? "projectAllow" : "projectDeny"
        : resolution.source === "session" && resolution.via === "sessionGrant" ? "sessionGrant" : undefined;
      if (source) receipts.record(sessionId, messageId, id, invocationId, { source });
      if (resolution.precheck) receipts.record(sessionId, messageId, id, invocationId, { precheck: resolution.precheck });
    },
    onDelta: (sessionId, messageId, delta) => {
      // Automation-injected loop turns report their reply text through the
      // observer; every other message id is a no-op there.
      appendObservedReplyDelta(messageId, delta);
      sessions.updateMessage(sessionId, messageId, (m) => {
        m.parts = appendText(m.parts, delta);
      });
      send(IPC.chatDelta, { sessionId, messageId, delta });
    },
    // Structured tool events: persist the part on the assistant message and
    // broadcast it so the renderer mirrors the live stream part-by-part.
    onTool: (sessionId, messageId, part) => {
      // LiveToolPart carries the session spine's optional isError; the shared
      // contract requires it, so normalize at this boundary.
      const normalized: ChatToolEvent["part"] =
        part.type === "toolCall"
          ? part
          : {
              type: "toolResult",
              toolCallId: part.toolCallId,
              content: part.content,
              ...(part.previewRef ? { previewRef: part.previewRef } : {}),
              isError: part.isError === true,
              ...(validToolOutcome(part.outcome, part.isError) && { outcome: part.outcome }),
              durationMs: part.durationMs,
              invocationId: part.invocationId,
            };
      let precheck: PermissionPrecheck | undefined;
      if (normalized.type === "toolCall") {
        receipts.begin(sessionId, messageId, normalized.id, normalized.invocationId);
      } else {
        requests?.origins.finish(sessionId, normalized.invocationId);
        const receipt = receipts.take(sessionId, messageId, normalized.toolCallId, normalized.invocationId);
        precheck = receipt?.precheck;
        if (receipt?.source) {
          normalized.permissionSource = receipt.source;
          // 只标记原样出现在此次拒绝结果末尾的附注，避免解析提示词或重复落盘。
          if (receipt.note && normalized.isError && normalized.content.endsWith(receipt.note)) {
            normalized.permissionNoteStart = normalized.content.length - receipt.note.length;
          }
        }
      }
      sessions.updateMessage(sessionId, messageId, (m) => {
        m.parts.push(normalized);
      });
      if (normalized.type === "toolResult" && normalized.invocationId) {
        try { lifecycle?.finished?.(sessionId, messageId, normalized.invocationId); }
        catch { /* 清理失败保留待核查记录，不能中断真实结果的投递。 */ }
      }
      // 预审理由只发给本次调用的界面，不能改动上面已交给会话存储的对象。
      const livePart = precheck ? { ...normalized, precheck } : normalized;
      send(IPC.chatTool, { sessionId, messageId, part: livePart });
    },
    onThinking: (sessionId, messageId, delta) => {
      sessions.updateMessage(sessionId, messageId, (m) => {
        const last = m.parts[m.parts.length - 1];
        if (last?.type === "thinking") last.text += delta;
        else m.parts.push({ type: "thinking", text: delta });
      });
      send(IPC.chatThinking, { sessionId, messageId, delta });
    },
    onCompleted: (sessionId, messageId, completion) => {
      requests?.origins.done(sessionId, messageId);
      receipts.clear(sessionId, messageId);
      markObservedReplyCompleted(messageId, completion.aborted || completion.finishReason === "aborted");
      if (completion.aborted || completion.finishReason === "error") {
        markObservedReplyError(messageId, "Turn did not complete");
      }
      const mirrored: ChatCompletionMetadata = {
        ...(completion.providerId ? { providerId: completion.providerId } : {}),
        ...(completion.modelId ? { modelId: completion.modelId } : {}),
        ...(completion.usageIncomplete !== undefined ? { usageIncomplete: completion.usageIncomplete } : {}),
        ...(completion.usage ? { usage: completion.usage } : {}),
        finishReason: completion.finishReason,
        aborted: completion.aborted,
        ...(completion.responseId ? { responseId: completion.responseId } : {}),
      };
      sessions.updateMessage(sessionId, messageId, (m) => {
        m.streaming = false;
        m.completion = mirrored;
      });
      send(IPC.chatDone, { sessionId, messageId, completion: mirrored });
      notifyTurnEvent?.("completed", sessionId, { aborted: mirrored.aborted });
    },
    // 尚无真实容量的会话仅存储内部累计，不向界面发送零容量占位。
    onContextUsage: (sessionId, raw) => {
      const metered: ChatContextUsageSnapshot = structuredClone(raw);
      sessions.updateContextUsage(sessionId, metered);
      if (metered.cacheOnly) return;
      send(IPC.chatContextUsage, { sessionId, snapshot: metered } satisfies ChatContextUsageEvent);
    },
    onError: (sessionId, messageId, error) => {
      requests?.origins.done(sessionId, messageId);
      // 入账前的失败由清单接管。此时不存在可终止的回复，不能误关另一轮的审批。
      if (provisional?.(sessionId, messageId)) return;
      receipts.clear(sessionId, messageId);
      // Automation-injected loop turns record the error so an errored turn is
      // judged unproductive even when the runtime mirrored warning text into
      // the collected reply; every other message id is a no-op there.
      markObservedReplyError(messageId, error);
      sessions.updateMessage(sessionId, messageId, (m) => {
        m.streaming = false;
      });
      send(IPC.chatError, { sessionId, messageId, error });
      notifyTurnEvent?.("failed", sessionId);
      logger.warn("harness error", { sessionId, messageId, error });
    },
    askPermission: async (sessionId, messageId, ask) => {
      const { signal } = ask;
      if (signal?.aborted) return "deny";
      const origin = ask.origin ?? ask.call.origin;
      const event: ChatPermissionEvent = {
        sessionId,
        messageId,
        requestId: ask.requestId,
        ...(validToolId(ask.call.invocationId) && { invocationId: ask.call.invocationId }),
        ...(origin ? { origin } : {}),
        ...(ask.call.precheck ? { precheck: ask.call.precheck } : {}),
        toolName: ask.call.toolName,
        args: ask.call.args,
        resource: { ...ask.call.resource },
      };
      const target = ruleTarget(event, permissionRoot?.(sessionId), ask.workspaceRoot);
      if (!target.ok) event.ruleUnavailable = target.reasonCode;
      return awaitApproval(pendingAsks, event, ask, {
        lifecycle,
        currentSession: requests?.bind(sessionId),
        refresh: requests?.refresh,
        timeoutMs: questionAutoContinue?.() === true ? QUESTION_AUTO_CONTINUE_TIMEOUT_MS : undefined,
        publish() {
          send(IPC.chatPermission, event);
          notifyTurnEvent?.("permission", sessionId);
        },
        dismiss() { send(IPC.chatPermissionSettled, { sessionId, requestId: ask.requestId }); },
        receipt(receipt, note) {
          // 只有显式决定带回执，超时和停止不能冒充用户拒绝。
          if (origin?.kind === "subagent") {
            if (ask.call.precheck) children.answered(sessionId, origin.childId, ask.call.invocationId, ask.call.toolName, receipt);
          } else if (ask.call.toolCallId !== undefined) {
            const withNote = receipt === "deniedNote" || receipt === "savedDenyNote";
            receipts.record(sessionId, messageId, ask.call.toolCallId, ask.call.invocationId, {
              source: receipt, note: withNote ? note : undefined,
            });
          }
        },
      });
    },
    log: (level, msg, data) => {
      // Route by severity — a runtime dispose failure arrives as "error"
      // and must reach logger.error, not sink into the info stream.
      const entry = { msg, data: String(data) };
      if (level === "error") logger.error("harness", entry);
      else if (level === "warn") logger.warn("harness", entry);
      else logger.info("harness", entry);
    },
  };
}
