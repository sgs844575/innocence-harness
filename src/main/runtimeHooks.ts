// Runtime UI-bridge hooks (split out of harnessGlue by responsibility): the
// HarnessRuntime hook bundle that mirrors agent events into the session
// store and the renderer (deltas, structured tool parts, thinking,
// completion, errors) plus the permission-ask bridge that surfaces an ask as
// a renderer dialog (questionAutoContinue 开启时带 5 分钟自动拒绝兜底，
// 关闭时一直等待用户回答).
import type { BrowserWindow } from "electron";
import type { ContextUsageSnapshot } from "@innocenceharness/harness-context-meter";
import type { RuntimeHooks } from "@innocenceharness/harness-electron";
import {
  IPC,
  appendText,
  type ChatCompletionMetadata,
  type ChatContextUsageEvent,
  type ChatContextUsageSnapshot,
  type ChatPermissionEvent,
  type ChatToolEvent,
  type PermissionChoice,
  type PermissionPrecheck,
  type PermissionSource,
} from "../shared/ipc";
import * as sessions from "./sessions";
import { appendObservedReplyDelta, markObservedReplyError } from "./automationReplyObserver";
import { getMainWindow } from "./appWindow";
import { logger } from "./logger";
import { ruleTarget, type PendingPermissionRegistry } from "./permissionActions";
import { appendSubagentHistoryEvent } from "./subagentHistoryStore";
import { createSubagentPrechecks } from "./subagentPrecheck";
export type { PendingPermission, PendingPermissionRegistry } from "./permissionActions";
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

export function cancelPendingAsks(pendingAsks: PendingPermissionRegistry, sessionId: string): void {
  for (const pending of pendingAsks.values()) {
    if (pending.sessionId === sessionId) pending.finish("deny");
  }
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
): RuntimeHooks {
  // 权限决议先于工具结果到达。按回合和调用分别关联，旧事件不推断来源。
  type Receipt = { source?: PermissionSource; note?: string; precheck?: PermissionPrecheck };
  const receipts = new Map<string, Map<string, Receipt>>();
  const children = createSubagentPrechecks();
  const turnKey = (sessionId: string, messageId: string) => JSON.stringify([sessionId, messageId]);
  function recordReceipt(sessionId: string, messageId: string, id: string, receipt: Receipt) {
    const key = turnKey(sessionId, messageId);
    const byCall = receipts.get(key) ?? new Map<string, Receipt>();
    byCall.set(id, { ...byCall.get(id), ...receipt });
    receipts.set(key, byCall);
  }
  return {
    onSubagentLifecycle: (event) => {
      appendSubagentHistoryEvent(sessions.sessionSubagentHistoryFile(event.parentSessionId), event, Date.now());
      send(IPC.subagentLifecycle, children.live(event));
    },
    onPermission: (sessionId, messageId, { id, origin, resolution, invocationId, toolName }) => {
      // 子代理工具结果走独立的生命周期通道，不能按同名调用关联到父会话。
      if (origin?.kind === "subagent") {
        if (resolution.precheck) children.decided(sessionId, origin.childId, invocationId, toolName, resolution.precheck);
        return;
      }
      const source = resolution.source === "project"
        ? resolution.decision === "allow" ? "projectAllow" : "projectDeny"
        : resolution.source === "session" && resolution.via === "sessionGrant" ? "sessionGrant" : undefined;
      if (source) recordReceipt(sessionId, messageId, id, { source });
      if (resolution.precheck) recordReceipt(sessionId, messageId, id, { precheck: resolution.precheck });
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
              durationMs: part.durationMs,
              invocationId: part.invocationId,
            };
      let precheck: PermissionPrecheck | undefined;
      if (normalized.type === "toolResult") {
        const key = turnKey(sessionId, messageId);
        const byCall = receipts.get(key);
        const receipt = byCall?.get(normalized.toolCallId);
        precheck = receipt?.precheck;
        if (receipt?.source) {
          normalized.permissionSource = receipt.source;
          // 只标记原样出现在此次拒绝结果末尾的附注，避免解析提示词或重复落盘。
          if (receipt.note && normalized.isError && normalized.content.endsWith(receipt.note)) {
            normalized.permissionNoteStart = normalized.content.length - receipt.note.length;
          }
        }
        byCall?.delete(normalized.toolCallId);
        if (byCall?.size === 0) receipts.delete(key);
      }
      sessions.updateMessage(sessionId, messageId, (m) => {
        m.parts.push(normalized);
      });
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
      receipts.delete(turnKey(sessionId, messageId));
      if (completion.aborted || completion.finishReason === "error") {
        markObservedReplyError(messageId, "Turn did not complete");
      }
      const mirrored: ChatCompletionMetadata = {
        ...(completion.providerId ? { providerId: completion.providerId } : {}),
        ...(completion.modelId ? { modelId: completion.modelId } : {}),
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
    // 主路由上下文计量：镜像进会话存储（查询面回放）并广播渲染层。runtime
    // 在钩子前已富化（会话级 cache 累计 + contextWindow）——contextWindow
    // 是富化后的运行时属性（包类型面未声明），按富化形状收窄后展开。
    onContextUsage: (sessionId, raw) => {
      const snapshot = raw as ContextUsageSnapshot & { contextWindow?: number };
      const metered: ChatContextUsageSnapshot = {
        ...snapshot,
        breakdown: { ...snapshot.breakdown },
        cache: { ...snapshot.cache },
        ...(snapshot.contextWindow !== undefined ? { contextWindow: snapshot.contextWindow } : {}),
      };
      sessions.updateContextUsage(sessionId, metered);
      send(IPC.chatContextUsage, { sessionId, snapshot: metered } satisfies ChatContextUsageEvent);
    },
    onError: (sessionId, messageId, error) => {
      receipts.delete(turnKey(sessionId, messageId));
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
        ...(origin ? { origin } : {}),
        ...(ask.call.precheck ? { precheck: ask.call.precheck } : {}),
        toolName: ask.call.toolName,
        args: ask.call.args,
        resource: { ...ask.call.resource },
      };
      const target = ruleTarget(event, permissionRoot?.(sessionId), ask.workspaceRoot);
      if (!target.ok) event.ruleUnavailable = target.reasonCode;
      return new Promise<PermissionChoice | { response: "deny"; note: string }>((resolve) => {
        let settled = false;
        const cancel = () => finish("deny");
        const finish = (choice: PermissionChoice, note?: string, receipt?: PermissionSource) => {
          if (settled) return;
          settled = true;
          // 只有显式决定带回执，超时和停止不能冒充用户拒绝。
          if (receipt && origin?.kind === "subagent") {
            if (ask.call.precheck) children.answered(sessionId, origin.childId, ask.call.invocationId, ask.call.toolName, receipt);
          } else if (receipt && ask.call.toolCallId) {
            const withNote = receipt === "deniedNote" || receipt === "savedDenyNote";
            recordReceipt(sessionId, messageId, ask.call.toolCallId, { source: receipt, note: withNote ? note : undefined });
          }
          signal?.removeEventListener("abort", cancel);
          pendingAsks.delete(ask.requestId);
          if (timer !== undefined) clearTimeout(timer);
          resolve(choice === "deny" && note?.trim() ? { response: "deny", note } : choice);
          send(IPC.chatPermissionSettled, { sessionId, requestId: ask.requestId });
        };
        // questionAutoContinue 开启：5 分钟未答自动按拒绝落定——循环带着
        // 拒绝结果继续前进（"deny" 失败关闭）。关闭：不设任何定时器，
        // 提问一直等待用户回答。取值以提问发起时的设置快照为准。
        const timer = questionAutoContinue?.() === true
          ? setTimeout(cancel, QUESTION_AUTO_CONTINUE_TIMEOUT_MS)
          : undefined;
        pendingAsks.set(ask.requestId, { sessionId, event, workspaceRoot: ask.workspaceRoot, finish });
        signal?.addEventListener("abort", cancel, { once: true });
        send(IPC.chatPermission, event);
        notifyTurnEvent?.("permission", sessionId);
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
