// 会话聊天流：按激活会话装载消息 + 订阅流式事件进 reducer。
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef } from "react";
import type {
  AttachmentPart,
  ChatQuestionResponse,
  PermissionChoice,
  PermissionResponseOptions,
  PermissionResult,
} from "../../../shared/ipc";
import { attachmentPartsOf } from "../../../shared/ipc";
import { api, hasBridge } from "../lib/ipc";
import { isScannedPdf, scanErrorKey, type Translate } from "../lib/scannedPdf";
import { initialChatStreamState, reduceChatStream, type ChatStreamState } from "./chatStream";
import { useRequestCards, type ReplayRequest } from "../components/pendingRequests/cards/useRequestCards";
import { useChatHistory, type HistoryRecovery } from "./useChatHistory";
import {
  usePermissionRequestLifecycle,
  type PermissionRequestLifecycle as PermissionLifecycle,
} from "./permissionRequestLifecycle";

export interface ChatStreamController extends ChatStreamState {
  /** 只有成功重写会话历史才使基于原消息身份的视图失效。 */
  historyRevision: number;
  replayRequest: ReplayRequest;
  historyLoading: boolean;
  historyRecovery?: HistoryRecovery;
  send: (text: string, attachments?: AttachmentPart[]) => Promise<void>;
  /** 编辑重发。扫描件先等待宿主确认，再替换历史；其他消息先乐观替换。 */
  resend: (messageId: string, text: string) => Promise<void>;
  stop: () => Promise<void>;
  respondPermission: (
    requestId: string,
    choice: PermissionChoice,
    options?: PermissionResponseOptions,
  ) => Promise<void | PermissionResult>;
  setPermissionNote: (requestId: string, note: string) => void;
  setPermissionDenialOpen: (requestId: string, open: boolean) => void;
  /** 询问卡作答：answers 与请求问题对齐；null = 跳过。 */
  respondQuestion: (requestId: string, response: ChatQuestionResponse) => Promise<void>;
}

/** 乐观用户气泡 id：渲染层生成并透传给主进程落账（同 id），后续编辑重发
 *  的存储截断才能找到这条消息。 */
const userMessageId = (): string =>
  `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}_u`;

// 桥接异常可能带方法名和宿主诊断。接收失败交给现有双语提示，附件门控仍展示可操作的具体说明。
function sendErrorDetail(error: unknown): string | undefined {
  if (!(error instanceof Error)) return;
  const message = error.message;
  const internal = ["Pending input", "Session", "Session history", "Session storage", "Workspace"];
  if (internal.some((name) => message === name + " unavailable" || message.endsWith(": " + name + " unavailable"))) return;
  return message;
}

export function useChatStream({
  t,
  activeId,
  ensureSessionForSend,
  onError,
  permissionLifecycle,
}: {
  t?: Translate;
  activeId: string | null;
  ensureSessionForSend: () => Promise<string>;
  /** App 级共享所有者；独立调用方使用 hook 内的局部所有者。 */
  permissionLifecycle?: PermissionLifecycle;
  /** detail 非空时优先直显（主进程结构化拒绝文案），否则按 kind 取 i18n。 */
  onError: (kind: string, detail?: string) => void;
}): ChatStreamController {
  const localLifecycle = usePermissionRequestLifecycle();
  const owner = permissionLifecycle ?? localLifecycle;
  const [stream, dispatch] = useReducer(reduceChatStream, initialChatStreamState);
  const [historyRevision, markRewritten] = useReducer((revision: number) => revision + 1, 0);
  // 恢复的消息编号可能跨会话重复。目标历史返回前不能用来源消息执行编辑或分叉。
  const { historyLoading, historyRecovery, restoreAfterResend, receiveUsage, receiveReply } = useChatHistory(activeId, dispatch);
  const state = historyLoading ? initialChatStreamState : stream;
  useLayoutEffect(() => permissionLifecycle?.childQuestions.observe(activeId, state.question),
    [permissionLifecycle, activeId, state.question]);
  const activeIdRef = useRef(activeId);
  const visit = useRef(0);
  if (activeIdRef.current !== activeId) visit.current++;
  activeIdRef.current = activeId;
  const stateRef = useRef(state);
  stateRef.current = state;

  const { endTurn, ...cards } = useRequestCards(activeId, owner, !permissionLifecycle, dispatch);

  // 事件订阅常驻：按事件携带的 sessionId 过滤到当前激活会话。
  useEffect(() => {
    if (!hasBridge()) return;
    const forActive = (sessionId: string) => sessionId === activeIdRef.current;
    const independentRequests = typeof api.listPendingRequests === "function";
    const offs = [
      api.onChatAutomationStarted?.((event) => {
        if (forActive(event.sessionId)) receiveReply({ type: "automation-started", event });
      }),
      api.onChatInputReturned?.((event) => {
        if (forActive(event.sessionId)) receiveReply({ type: "input-returned", event });
      }),
      api.onChatDelta((e) => {
        if (forActive(e.sessionId)) receiveReply({ type: "delta", messageId: e.messageId, delta: e.delta, at: Date.now() });
      }),
      api.onChatThinking((e) => {
        if (forActive(e.sessionId)) receiveReply({ type: "thinking", messageId: e.messageId, delta: e.delta, at: Date.now() });
      }),
      api.onChatTool((e) => {
        if (forActive(e.sessionId)) receiveReply({ type: "tool", messageId: e.messageId, part: e.part, at: Date.now() });
      }),
      api.onChatDone((e) => {
        if (!independentRequests) endTurn(e.sessionId, e.messageId);
        if (forActive(e.sessionId)) receiveReply({ type: "done", messageId: e.messageId, completion: e.completion, independentRequests });
      }),
      api.onChatError((e) => {
        if (!independentRequests) endTurn(e.sessionId, e.messageId);
        if (forActive(e.sessionId)) receiveReply({ type: "error", messageId: e.messageId, error: e.error, independentRequests });
      }),
      api.onChatContextUsage((e) => {
        if (forActive(e.sessionId)) receiveUsage(e.snapshot);
      }),
    ];
    return () => offs.forEach((off) => off?.());
  }, [endTurn, receiveUsage, receiveReply]);

  const send = useCallback(
    async (text: string, attachments: AttachmentPart[] = []) => {
      if (historyRecovery) return;
      const content = text.trim();
      // 附件-only 轮也是真实用户轮（文本可为空）。
      if (!content && attachments.length === 0) return;
      const start = visit.current;
      const landing = activeIdRef.current === null;
      let sessionId: string;
      try {
        sessionId = await ensureSessionForSend();
      } catch (cause) {
        onError("createSession");
        if (attachments.some(isScannedPdf)) throw cause;
        return;
      }
      // 从落地页进入刚创建的会话属于同次发送。离开再返回则不能接纳旧界面的回执。
      const visible = () => start === visit.current ||
        (landing && visit.current === start + 1 && activeIdRef.current === sessionId);
      const id = userMessageId();
      if (visible()) dispatch({
        type: "send-local",
        message: {
          id,
          role: "user",
          parts: [
            ...(content ? [{ type: "text" as const, text: content }] : []),
            ...attachments,
          ],
          createdAt: Date.now(),
        },
      });
      try {
        await api.sendMessage(sessionId, content, id, attachments.length > 0 ? attachments : undefined);
      } catch (error) {
        // 拒绝（附件门控等）：撤回乐观气泡、透出主进程的可行动文案，并向
        // 调用方重抛——输入卡据此恢复文本与附件草稿（规格 §7 不丢用户选择）。
        if (visible()) {
          dispatch({ type: "send-failed", messageId: id });
          onError("sendMessage", attachments.some(isScannedPdf) ? t?.(scanErrorKey(error)) : sendErrorDetail(error));
        }
        throw error;
      }
    },
    [ensureSessionForSend, onError, historyRecovery, t],
  );

  const stop = useCallback(async () => {
    const { messages } = stateRef.current;
    const active = activeIdRef.current;
    if (active === null) return;
    const streamingMessage = [...messages].reverse().find((m) => m.streaming === true);
    if (streamingMessage) {
      await api.stopMessage(active, streamingMessage.id).catch(() => undefined);
    }
  }, []);

  const resend = useCallback(
    async (messageId: string, text: string) => {
      if (historyRecovery) return;
      const content = text.trim();
      // 编辑重发保留被编辑消息的附件（替换文本、保留图片）：乐观气泡与
      // 主进程落账同一形状（[text, ...attachments]）。
      const beforeResend = stateRef.current.messages;
      const attachments = attachmentPartsOf(beforeResend.find((m) => m.id === messageId)?.parts ?? []);
      const scan = attachments.some(isScannedPdf);
      if (!content && !scan) return;
      const start = visit.current;
      let sessionId: string;
      try {
        sessionId = await ensureSessionForSend();
      } catch (cause) {
        onError("createSession");
        if (scan) throw cause;
        return;
      }
      if (scan && (visit.current !== start || activeIdRef.current !== sessionId)) return;
      const id = userMessageId();
      const message = {
        id, role: "user" as const,
        parts: [...(content ? [{ type: "text" as const, text: content }] : []), ...attachments],
        createdAt: Date.now(),
      };
      // 扫描件只有在宿主核对原件、页图和实际模型后才替换编辑框，拒绝时仍可继续编辑。
      if (!scan) dispatch({ type: "resend-local", messageId, message });
      try {
        const reply = await api.resendMessage(sessionId, messageId, content, id);
        if (scan && visit.current === start && activeIdRef.current === sessionId) {
          dispatch({ type: "resend-local", messageId, message, acceptedReplyId: reply.messageId });
        }
        if (activeIdRef.current === sessionId) markRewritten();
      } catch (cause) {
        if (scan) throw cause;
        // 截断已被主进程拒绝（运行中/任务绑定/未知消息）：提示并回读存储，
        // 恢复截断前的真态，避免乐观 UI 与存储分叉。
        onError("resendFailed");
        if (activeIdRef.current === sessionId) {
          await restoreAfterResend(sessionId, beforeResend);
        }
      }
    },
    [ensureSessionForSend, onError, historyRecovery, restoreAfterResend],
  );

  return {
    ...state,
    ...cards,
    historyRevision,
    historyLoading,
    historyRecovery,
    send,
    resend,
    stop,
  };
}
