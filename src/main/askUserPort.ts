// 一次调用冻结一张卡片和发起身份。队首发布、回放和用户操作共用同一登记表。
// 取消、超时和关机走同一个结算出口，不会给尚未发布的请求发送撤卡事件。
import type {
  PermissionOrigin,
  ChatQuestionEvent,
  ChatQuestionResponse,
} from "../shared/ipc";
import {
  ASK_USER_TOOL_NAME,
  type AskUserItem,
  type AskUserOutcome,
  type AskUserPort,
} from "@innocenceharness/plugin-ask";
import { requestOrigin } from "./pendingRequestOrigins";
import type { PendingRequestsHost } from "./pendingRequestsHost";
import { enqueueQuestion, interruptQuestions } from "./questionQueue";
import { QUESTION_AUTO_CONTINUE_TIMEOUT_MS } from "./runtimeHooks";

export interface PendingQuestion {
  sessionId: string;
  /** The exact event the card rendered from (replay on re-activation). */
  event: ChatQuestionEvent;
  finish: (response: ChatQuestionResponse) => boolean | void;
}

export type PendingQuestionRegistry = Map<string, PendingQuestion>;

/** Per-session ask queue drain promises (shared, like the registry). */
export type AskUserQueueRegistry = Map<string, Promise<void>>;

/** Stop/dispose: every pending question of the session settles as skipped. */
export function cancelPendingQuestions(
  pendingQuestions: PendingQuestionRegistry,
  sessionId: string,
): void {
  interruptQuestions(pendingQuestions, sessionId);
}

/** App shutdown: no question may block on a card that will never be answered. */
export function rejectPendingQuestions(pendingQuestions: PendingQuestionRegistry): void {
  interruptQuestions(pendingQuestions);
}

/** Pending cards of one session, oldest first (replay on re-activation). */
export function pendingQuestionEvents(
  pendingQuestions: PendingQuestionRegistry,
  sessionId: string,
): ChatQuestionEvent[] {
  const events: ChatQuestionEvent[] = [];
  for (const pending of pendingQuestions.values()) {
    if (pending.sessionId === sessionId) events.push(pending.event);
  }
  return events;
}

/** Host dependencies the port needs (all injected; keeps this module testable). */
export interface AskUserPortDeps {
  /** Shared pending-question registry the respond port resolves through. */
  pendingQuestions: PendingQuestionRegistry;
  /** Shared per-session ask queue (one card per session at a time). */
  askQueues: AskUserQueueRegistry;
  /** Broadcast face (main-window webContents.send of the chat:question event). */
  send(event: ChatQuestionEvent): void;
  /** Settlement notice face (chat:question-settled { requestId }). */
  sendSettled(requestId: string, sessionId?: string): void;
  requests?: PendingRequestsHost;
  /** Best-effort assistant message id of the asking turn (card correlation). */
  resolveMessageId?(sessionId: string): string;
  /** questionAutoContinue snapshot read at ask time (timer vs no timeout). */
  questionAutoContinue(): boolean;
  /** Optional desktop notify face (same "permission" kind as permission asks). */
  notify?(sessionId: string): void;
}

/** Identity of the route session the port is bound to. */
export interface AskUserIdentity {
  sessionId: string;
  routeId: string;
  taskId?: string;
}

export interface AuthorizationBuild {
  extension?: ChatQuestionEvent["extension"];
  kind?: "question" | "authorization";
  messageId: string;
  origin?: PermissionOrigin;
  signal?: AbortSignal;
}

let askSeq = 0;
const nextRequestId = (): string =>
  `ask_${Date.now().toString(36)}_${(askSeq++).toString(36)}`;

/** Maps the plugin's pure question shape onto the IPC mirror shape. */
function toEventQuestions(questions: readonly AskUserItem[]): ChatQuestionEvent["questions"] {
  return questions.map((item) => ({
    question: item.question,
    ...(item.header !== undefined ? { header: item.header } : {}),
    options: item.options.map((option) => ({
      label: option.label,
      ...(option.description !== undefined ? { description: option.description } : {}),
    })),
    ...(item.multiSelect !== undefined ? { multiSelect: item.multiSelect } : {}),
  }));
}

function checkedAnswers(questions: AskUserItem[], value: NonNullable<ChatQuestionResponse>, consent: boolean) {
  const invalid = () => { throw new Error("Invalid question response"); };
  if (!Array.isArray(value?.answers) || value.answers.length !== questions.length) invalid();
  return questions.map((item, index) => {
    const reply = value.answers[index];
    if (!reply || reply.question !== item.question || !Array.isArray(reply.answers) || !reply.answers.length ||
        (!item.multiSelect && reply.answers.length !== 1)) return invalid();
    const answers = [...reply.answers];
    if (answers.some(answer => typeof answer !== "string" || !answer.trim()) ||
        new Set(answers).size !== answers.length ||
        (consent && !item.options.some(option => option.label === answers[0]))) return invalid();
    return { question: item.question, answers };
  });
}

/** 授权仅使用单独传入的构建期身份。普通工具始终使用本次执行的 signal。 */
export function createAskUserPort(
  deps: AskUserPortDeps, identity: AskUserIdentity, authorization?: AuthorizationBuild,
): AskUserPort {
  const { sessionId, routeId, taskId } = identity;
  const route = { sessionId, routeId, taskId };
  return (questions, context): Promise<AskUserOutcome> => {
    const { scope } = context ?? {};
    const signal = authorization ? authorization.signal : context?.signal;
    const validOwner = deps.requests?.bind(sessionId);
    const source = authorization
      ? { messageId: authorization.messageId, origin: requestOrigin(authorization.origin, route) }
      : deps.requests?.origins.take(route, scope);
    if (signal?.aborted || (scope?.sessionId && scope.sessionId !== sessionId) ||
        (scope?.routeId && scope.routeId !== routeId) || (scope?.taskId && scope.taskId !== taskId))
      return Promise.resolve({ status: "skipped" });
    const messageId = source?.messageId ?? (!deps.requests ? deps.resolveMessageId?.(sessionId) : undefined) ?? "";
    // 仅映射本次实际执行的扩展，不能借用连接构建期的编号或另一张卡的消息归属。
    const grant = authorization?.kind === "question" && authorization.extension && scope
      ? deps.requests?.origins.extension(route, scope) : undefined;
    const invocationId = grant && grant.messageId === messageId && grant.origin.kind === source?.origin?.kind &&
      grant.origin.childId === source.origin.childId ? grant.invocationId : undefined;
    const expected = toEventQuestions(questions);

    return new Promise<AskUserOutcome>((resolve) => {
      let entry: PendingQuestion | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let settled = false;
      const cancel = () => finish(null);
      const current = () => !signal?.aborted && (!validOwner || validOwner());
      const release = enqueueQuestion(deps.pendingQuestions, deps.askQueues, sessionId, { publish, cancel });
      if (!release) { resolve({ status: "skipped" }); return; }
      signal?.addEventListener("abort", cancel, { once: true });

      function finish(value: ChatQuestionResponse) {
        if (settled) return false;
        const requestId = entry?.event.requestId;
        const published = requestId && deps.pendingQuestions.get(requestId) === entry;
        const accepted = !!published && current();
        const answers = value !== null && accepted ? checkedAnswers(expected, value, !!authorization) : undefined;
        settled = true;
        signal?.removeEventListener("abort", cancel);
        if (timer !== undefined) clearTimeout(timer);
        release?.();
        if (requestId && published) {
          deps.pendingQuestions.delete(requestId);
          try { deps.sendSettled(requestId, sessionId); } catch { /* 窗口可重新读取登记表。 */ }
          deps.requests?.refresh();
        }
        resolve(answers ? { status: "answered", answers } : { status: "skipped" });
        return accepted;
      }

      function publish() {
        if (settled) return;
        if (!current()) { cancel(); return; }
        const requestId = nextRequestId();
        const event: ChatQuestionEvent = {
          sessionId, messageId, requestId, toolName: ASK_USER_TOOL_NAME,
          kind: authorization ? authorization.kind ?? "authorization" : "question",
          ...(invocationId && { invocationId }),
          ...(authorization?.extension && { extension: { ...authorization.extension } }),
          ...(source?.origin && { origin: source.origin }),
          questions: toEventQuestions(expected),
        };
        let timeout = false;
        try { timeout = deps.questionAutoContinue() === true; } catch { /* 未能确认设置时继续等待。 */ }
        if (settled || !current()) { cancel(); return; }
        entry = { sessionId, event, finish };
        if (timeout) timer = setTimeout(cancel, QUESTION_AUTO_CONTINUE_TIMEOUT_MS);
        deps.pendingQuestions.set(requestId, entry);
        try { deps.send(event); } catch { /* 窗口重建不影响请求存活。 */ }
        deps.requests?.refresh();
        if (!settled) {
          try { deps.notify?.(sessionId); } catch { /* 通知失败不能代替用户答复。 */ }
        }
      }
    });
  };
}
