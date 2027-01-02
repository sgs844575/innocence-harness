// 聊天流式装配（纯函数，可单测）：把 chat:delta / chat:thinking / chat:tool /
// chat:done / chat:error 事件流折叠成消息列表。助手消息在首个事件到达时创建，
// 文本/思考增量并入末尾同类型 part，工具调用与结果按序追加（渲染层再配对）。
import {
  appendText,
  type ChatAutomationStartedEvent,
  type ChatInputReturnedEvent,
  type ChatCompletionMetadata,
  type ChatContextUsageSnapshot,
  type ChatMessage,
  type ChatPermissionEvent,
  type ChatQuestionEvent,
  type ToolCallPart,
  type ToolResultPart,
} from "../../../shared/ipc";
import { confirmedParts, insertAutomation, mergeLiveReplies, type TerminalReply } from "./chatAutomation";
import { withdrawPrompt } from "./withdrawPrompt";

interface PermissionDrafts {
  permissionNotes: Record<string, string>;
  permissionDenialOpen: Record<string, boolean>;
}

/** 仅标记本次流中的失败，避免把追加的错误提示当成缺少用量的旧终答。 */
export interface ChatStreamMessage extends ChatMessage {
  streamFailed?: boolean;
}

export interface ChatStreamState extends PermissionDrafts {
  messages: ChatStreamMessage[];
  streaming: boolean;
  /** 首个回复事件尚未出现时，按提交编号区分同时等待的人工输入。 */
  localSubmissions?: string[];
  /** 首次回读结束前记录宿主的插入位置，切换会话时随流状态一同清空。 */
  loadingStarts?: ChatAutomationStartedEvent[];
  /** 手动任务开始时宿主已经排入队列，但首个回复事件尚未到达的人工消息。 */
  queuedOrder?: string[];
  /** 待处理请求是唯一事实来源；当前卡始终取队列首项。 */
  pendingPermissions: ChatPermissionEvent[];
  permission: ChatPermissionEvent | null;
  question: ChatQuestionEvent | null;
  /** 最近一次上下文计量快照（chat:context 推送/切会话查询）。 */
  contextUsage: ChatContextUsageSnapshot | null;
}

function streamState(state: Omit<ChatStreamState, "permission">): ChatStreamState {
  return {
    ...state,
    get permission() {
      return this.pendingPermissions[0] ?? null;
    },
  };
}

function emptyPermissions() {
  return { pendingPermissions: [], permissionNotes: {}, permissionDenialOpen: {} };
}

function keepDraftsForRequests(state: PermissionDrafts, requests: ChatPermissionEvent[]): PermissionDrafts {
  const ids = new Set(requests.map((request) => request.requestId));
  return {
    permissionNotes: Object.fromEntries(Object.entries(state.permissionNotes).filter(([id]) => ids.has(id))),
    permissionDenialOpen: Object.fromEntries(Object.entries(state.permissionDenialOpen).filter(([id]) => ids.has(id))),
  };
}

export const initialChatStreamState: ChatStreamState = streamState({
  messages: [],
  streaming: false,
  loadingStarts: [],
  ...emptyPermissions(),
  question: null,
  contextUsage: null,
});

export type ChatStreamAction =
  | { type: "load" | "load-history"; messages: ChatMessage[]; ended?: ReadonlyMap<string, TerminalReply>; progress?: ReadonlySet<string> }
  | { type: "confirm-reply"; message: ChatMessage; error?: string }
  | { type: "reset" }
  | { type: "automation-started"; event: ChatAutomationStartedEvent }
  | { type: "input-returned"; event: ChatInputReturnedEvent }
  | { type: "send-local"; message: ChatMessage }
  /** 发送被主进程拒绝（附件门控等）：撤回乐观用户气泡，输入卡恢复草稿。 */
  | { type: "send-failed"; messageId: string }
  | { type: "resend-local"; messageId: string; message: ChatMessage; acceptedReplyId?: string }
  | { type: "delta"; messageId: string; delta: string; at: number }
  | { type: "thinking"; messageId: string; delta: string; at: number }
  | { type: "tool"; messageId: string; part: ToolCallPart | ToolResultPart; at: number }
  | { type: "done"; messageId: string; completion?: ChatCompletionMetadata; independentRequests?: boolean }
  | { type: "error"; messageId: string; error: string; independentRequests?: boolean }
  | { type: "permission"; event: ChatPermissionEvent }
  | { type: "permission-clear" }
  | { type: "permission-rehydrate"; sessionId: string; events: ChatPermissionEvent[]; retain?: ChatPermissionEvent[]; pendingPermissions?: ChatPermissionEvent[]; drafts?: Partial<PermissionDrafts> }
  | { type: "permission-settled"; sessionId: string; requestId: string }
  | { type: "permission-note"; requestId: string; note: string }
  | { type: "permission-denial-open"; requestId: string; open: boolean }
  | { type: "question"; event: ChatQuestionEvent }
  | { type: "question-clear" }
  /** 询问卡落定通知：仅当匹配当前卡（迟到/他卡的落定不误清）。 */
  | { type: "question-settled"; requestId: string; sessionId?: string }
  /** null = 查询确认该会话尚无快照，清掉残留。 */
  | { type: "context-usage"; snapshot: ChatContextUsageSnapshot | null };

// 只给连续接收增量的不可变状态记住位置。重载、重发、插队等产生新状态，
// 不复用旧位置。保留历史里同一编号的所有位置，避免把排队输入误当成当前回复。
interface ReplyPosition { id: string; indices: number[] }
const recentReply = new WeakMap<ChatStreamState, ReplyPosition>();

function locateReply(state: ChatStreamState, id: string): ReplyPosition {
  const recent = recentReply.get(state);
  if (recent?.id === id) return recent;
  const indices: number[] = [];
  for (let i = 0; i < state.messages.length; i++) {
    if (state.messages[i]!.id === id) indices.push(i);
  }
  return { id, indices };
}

function patchMessage(
  messages: ChatStreamMessage[],
  indices: number[],
  patch: (message: ChatStreamMessage) => ChatStreamMessage,
): ChatStreamMessage[] {
  let next = messages;
  for (const index of indices) {
    const original = messages[index]!;
    const changed = patch(original);
    if (changed === original) continue;
    if (next === messages) next = messages.slice();
    next[index] = changed;
  }
  return next;
}

function appendThinking(parts: ChatMessage["parts"], delta: string): ChatMessage["parts"] {
  const last = parts[parts.length - 1];
  if (last?.type === "thinking") {
    const next = [...parts];
    next[next.length - 1] = { type: "thinking", text: last.text + delta };
    return next;
  }
  return [...parts, { type: "thinking", text: delta }];
}

type Progress = Extract<ChatStreamAction, { type: "delta" | "thinking" | "tool" }>;

function appendReply(state: ChatStreamState, action: Progress): ChatStreamState {
  const { messageId, at } = action;
  const position = locateReply(state, messageId);
  function append(message: ChatStreamMessage): ChatStreamMessage {
    const parts = action.type === "tool" ? [...message.parts, action.part]
      : action.type === "thinking" ? appendThinking(message.parts, action.delta) : appendText(message.parts, action.delta);
    return message.streaming && parts === message.parts ? message : { ...message, streaming: true, parts };
  }
  let messages: ChatStreamMessage[];
  if (position.indices.length) {
    messages = patchMessage(state.messages, position.indices, append);
    if (messages === state.messages && state.streaming) return state;
  } else {
    const index = state.queuedOrder?.indexOf(messageId) ?? -1;
    const previous = index > 0 ? state.queuedOrder![index - 1] : undefined;
    const prompt = previous === undefined ? -1 : state.messages.findIndex(m => m.id === previous && m.role === "user");
    const insert = prompt < 0 ? state.messages.length : prompt + 1;
    const reply = append({ id: messageId, role: "assistant", parts: [], createdAt: at, streaming: true });
    messages = state.messages.slice();
    messages.splice(insert, 0, reply);
    position.indices.push(insert);
  }
  const next = streamState({ ...state, streaming: true, messages });
  recentReply.set(next, position);
  return next;
}

function reducePermission(state: ChatStreamState, action: ChatStreamAction): ChatStreamState {
  switch (action.type) {
    case "permission": {
      if (state.pendingPermissions.some((request) => request.requestId === action.event.requestId)) return state;
      return streamState({ ...state, pendingPermissions: [...state.pendingPermissions, action.event] });
    }
    case "permission-clear":
      return streamState({ ...state, ...emptyPermissions() });
    case "permission-rehydrate": {
      const seen = new Set<string>();
      const events = [...(action.pendingPermissions ?? []), ...(action.retain ?? []), ...action.events].filter((event) => {
        if (event.sessionId !== action.sessionId || seen.has(event.requestId)) return false;
        seen.add(event.requestId);
        return true;
      });
      // 生命周期快照中的空映射也有效，不能用旧状态重新展开已关闭的编辑区。
      const drafts = keepDraftsForRequests({
        permissionNotes: action.drafts?.permissionNotes ?? state.permissionNotes,
        permissionDenialOpen: action.drafts?.permissionDenialOpen ?? state.permissionDenialOpen,
      }, events);
      return streamState({ ...state, pendingPermissions: events, ...drafts });
    }
    case "permission-settled": {
      if (!state.pendingPermissions.some((request) => request.sessionId === action.sessionId && request.requestId === action.requestId)) return state;
      const pendingPermissions = state.pendingPermissions.filter(
        (request) => request.sessionId !== action.sessionId || request.requestId !== action.requestId,
      );
      return streamState({ ...state, pendingPermissions, ...keepDraftsForRequests(state, pendingPermissions) });
    }
    case "permission-note":
      return state.pendingPermissions.some((request) => request.requestId === action.requestId)
        ? streamState({ ...state, permissionNotes: { ...state.permissionNotes, [action.requestId]: action.note } })
        : state;
    case "permission-denial-open":
      return state.pendingPermissions.some((request) => request.requestId === action.requestId)
        ? streamState({ ...state, permissionDenialOpen: { ...state.permissionDenialOpen, [action.requestId]: action.open } })
        : state;
    default:
      return state;
  }
}

/** 仅旧窗口依赖回复结束兜底撤卡。子任务可能在父回复结束后仍然等待。 */
export function endsWithReply(request: ChatPermissionEvent | ChatQuestionEvent): boolean {
  return !request.origin || request.origin.kind === "main";
}

export function reduceChatStream(state: ChatStreamState, action: ChatStreamAction): ChatStreamState {
  switch (action.type) {
    case "load-history":
    case "load": {
      const starts = action.type === "load-history" ? state.loadingStarts : undefined;
      const messages = mergeLiveReplies(action.messages, state.messages, starts ?? [], action.ended, action.progress);
      return streamState({
        ...state,
        messages,
        loadingStarts: undefined,
        localSubmissions: state.localSubmissions?.filter((id) => messages.some((m) => m.id === id && m.role === "user")),
        queuedOrder: starts?.at(-1)?.messageOrder,
        streaming: messages.some((message) => message.role === "assistant" && message.streaming === true)
          || !!(starts?.length && state.streaming && state.messages.at(-1)?.role === "user"),
        // 切换时已先 reset，较早到达的目标会话审批和询问要保留。
        ...(action.type === "load" ? { ...emptyPermissions(), question: null } : {}),
      });
    }
    case "reset":
      return initialChatStreamState;
    case "confirm-reply": {
      const { indices } = locateReply(state, action.message.id);
      const messages = patchMessage(state.messages, indices, (m) =>
        m.role !== "assistant" || m.streaming || (m.streamFailed && action.error === undefined)
          ? m : { ...m, parts: confirmedParts(m, action.message, action.error) });
      return messages === state.messages ? state : streamState({ ...state, messages });
    }
    case "automation-started": {
      const messages = insertAutomation(state.messages, action.event);
      if (messages === state.messages) return state;
      return streamState({
        ...state,
        messages,
        streaming: state.streaming || messages.some((message) => message.streaming === true),
        queuedOrder: action.event.messageOrder,
        loadingStarts: state.loadingStarts && [...state.loadingStarts, action.event],
      });
    }
    case "send-local":
      return streamState({
        ...state, messages: [...state.messages, action.message], streaming: true,
        localSubmissions: [...(state.localSubmissions ?? []), action.message.id],
      });
    case "input-returned":
      return withdrawPrompt(state, action.event.promptId, action.event.streaming, action.event.messageId);
    case "send-failed":
      return withdrawPrompt(state, action.messageId, false);
    case "resend-local": {
      // 编辑重发的乐观截断：被编辑消息（含）之后的全部换成新用户消息；
      // 主进程失败时 useChatStream 会从存储重载恢复真态。
      const index = state.messages.findIndex((m) => m.id === action.messageId);
      // 需先核验附件时，首条回复可能早于确认回执进入时间线。
      if (action.acceptedReplyId && index < 0) return state;
      const kept = index < 0 ? state.messages : state.messages.slice(0, index);
      const received = action.acceptedReplyId && state.messages.find(m => m.role === "assistant" && m.id === action.acceptedReplyId);
      return streamState({ ...state, messages: [...kept, action.message, ...(received ? [received] : [])],
        streaming: received ? !!received.streaming : true, localSubmissions: [action.message.id] });
    }
    case "delta":
    case "thinking":
    case "tool":
      return appendReply(state, action);
    case "done":
    case "error": {
      // 旧轮次的收尾不能清掉已经开始的下一轮及其他承载者的决定。
      const keep = (card: ChatPermissionEvent | ChatQuestionEvent) =>
        action.independentRequests || card.messageId !== action.messageId || !endsWithReply(card);
      const pendingPermissions = state.pendingPermissions.every(keep)
        ? state.pendingPermissions : state.pendingPermissions.filter(keep);
      return streamState({
        ...state,
        localSubmissions: undefined,
        streaming: state.messages.some(m => m.id !== action.messageId && m.role === "assistant" && m.streaming),
        pendingPermissions,
        ...(pendingPermissions !== state.pendingPermissions && keepDraftsForRequests(state, pendingPermissions)),
        question: state.question && keep(state.question) ? state.question : null,
        messages: patchMessage(state.messages, locateReply(state, action.messageId).indices, (m) => ({
          ...m,
          streaming: false,
          ...(action.type === "error"
            ? { streamFailed: true, parts: appendText(m.parts, `\n\n⚠ ${action.error}`) }
            : action.completion ? { completion: action.completion } : {}),
        })),
      });
    }
    case "permission":
    case "permission-clear":
    case "permission-rehydrate":
    case "permission-settled":
    case "permission-note":
    case "permission-denial-open":
      return reducePermission(state, action);
    case "question":
      return streamState({ ...state, question: action.event });
    case "question-clear":
      return streamState({ ...state, question: null });
    case "question-settled":
      return state.question?.requestId === action.requestId && (!action.sessionId || action.sessionId === state.question.sessionId)
        ? streamState({ ...state, question: null })
        : state;
    case "context-usage":
      return streamState({ ...state, contextUsage: action.snapshot });
    default:
      return state;
  }
}
