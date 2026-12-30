import { useCallback, useEffect, useMemo, useRef, type Dispatch } from "react";
import type { ChatQuestionEvent, ChatQuestionResponse, PermissionChoice, PermissionResponseOptions } from "../../../../../shared/ipc";
import type { PendingRequestRef } from "../../../../../shared/pendingRequestsIpc";
import { api, hasBridge } from "../../../lib/ipc";
import { endsWithReply, type ChatStreamAction } from "../../../state/chatStream";
import type { PermissionRequestLifecycle } from "../../../state/permissionRequestLifecycle";

interface QuestionRead {
  changed: boolean;
  settled: Set<string>;
  ended: Set<string>;
  promise: Promise<void>;
}

interface Visit {
  id: string | null;
  question?: ChatQuestionEvent;
  answering?: ChatQuestionEvent;
  reading?: QuestionRead;
  permissions?: Promise<void>;
}

export type ReplayRequest = (ref: PendingRequestRef) => Promise<void>;

/** 会话切换与同一会话的重试各有自己的读取身份，实时到达和落定始终优先。 */
export function useRequestCards(activeId: string | null, owner: PermissionRequestLifecycle,
  local: boolean, dispatch: Dispatch<ChatStreamAction>) {
  const visit = useMemo<Visit>(() => ({ id: activeId }), [activeId, owner]);
  const current = useRef<Visit | undefined>(visit);
  current.current = visit;

  const sync = useCallback((sessionId: string) => {
    if (current.current?.id !== sessionId) return;
    dispatch({
      type: "permission-rehydrate", sessionId, events: [],
      pendingPermissions: owner.requests(sessionId), drafts: owner.snapshot(sessionId),
    });
  }, [owner, dispatch]);

  const settle = useCallback((active: Visit, requestId: string) => {
    active.reading?.settled.add(requestId);
    if (active.question?.requestId !== requestId) return;
    active.question = undefined;
    if (active.id && current.current === active)
      dispatch({ type: "question-settled", sessionId: active.id, requestId });
  }, [dispatch]);

  const endTurn = useCallback((sessionId: string, messageId: string) => {
    const active = current.current;
    if (!active || active.id !== sessionId || !messageId) return;
    owner.endTurn(sessionId, messageId);
    active.reading?.ended.add(messageId);
    if (active.question?.messageId === messageId && endsWithReply(active.question)) settle(active, active.question.requestId);
  }, [owner, settle]);

  // 必须先订阅再取快照，否则查询与事件之间有漏卡窗口。
  useEffect(() => {
    if (!hasBridge()) return;
    const offs = [
      owner.subscribeRequests(sync),
      api.onChatPermission(event => {
        if (current.current?.id === event.sessionId) owner.upsert(event.sessionId, event);
      }),
      local ? api.onChatPermissionSettled?.(event => owner.settle(event.sessionId, event.requestId)) : undefined,
      api.onChatQuestion(event => {
        const active = current.current;
        if (!active || active.id !== event.sessionId || active.reading?.settled.has(event.requestId)
          || (endsWithReply(event) && active.reading?.ended.has(event.messageId)) || active.question?.requestId === event.requestId) return;
        if (active.reading) active.reading.changed = true;
        active.question = event;
        dispatch({ type: "question", event });
      }),
      api.onChatQuestionSettled(event => {
        const active = current.current;
        if (active && (!event.sessionId || event.sessionId === active.id)) settle(active, event.requestId);
      }),
    ];
    return () => offs.forEach(off => off?.());
  }, [owner, sync, local, settle, dispatch]);

  const restore = useCallback((permission: boolean): Promise<void> => {
    if (!hasBridge() || current.current !== visit || !activeId) return Promise.resolve();
    if (permission) {
      if (!visit.permissions) {
        const load = () => api.chatPendingPermissions?.(activeId) ?? Promise.resolve([]);
        visit.permissions = owner.restore(activeId, load).then(() => {
          visit.permissions = undefined;
          if (current.current === visit) sync(activeId);
        });
      }
      return visit.permissions;
    }
    if (visit.reading) return visit.reading.promise;
    const read: QuestionRead = { changed: false, settled: new Set(), ended: new Set(), promise: Promise.resolve() };
    visit.reading = read;
    read.promise = (async () => {
      try {
        const events = await api.listPendingQuestions(activeId);
        if (current.current !== visit || visit.reading !== read || read.changed) return;
        const found = events.filter(e => e.sessionId === activeId && !read.settled.has(e.requestId)
          && !(endsWithReply(e) && read.ended.has(e.messageId))).at(-1);
        if (found && found.requestId !== visit.question?.requestId) {
          visit.question = found;
          dispatch({ type: "question", event: found });
        } else if (!found && visit.question) settle(visit, visit.question.requestId);
      } catch {
        // 读取失败不等于清空，主动定位的调用方会检查原卡并提示重试。
      } finally {
        if (visit.reading === read) visit.reading = undefined;
      }
    })();
    return read.promise;
  }, [activeId, visit, owner, sync, settle, dispatch]);

  useEffect(() => {
    current.current = visit;
    void restore(true);
    void restore(false);
    return () => {
      if (current.current === visit) current.current = undefined;
    };
  }, [restore, visit]);

  const replayRequest = useCallback<ReplayRequest>(ref =>
    ref.sessionId === activeId ? restore(ref.kind === "permission") : Promise.resolve(), [activeId, restore]);

  function setPermissionNote(requestId: string, note: string) {
    if (!activeId || current.current !== visit) return;
    owner.setNote(activeId, requestId, note);
    sync(activeId);
  }

  function setPermissionDenialOpen(requestId: string, open: boolean) {
    if (!activeId || current.current !== visit) return;
    owner.setDenialOpen(activeId, requestId, open);
    sync(activeId);
  }

  function respondPermission(requestId: string, choice: PermissionChoice, options?: PermissionResponseOptions) {
    if (!activeId || current.current !== visit) return Promise.resolve({ ok: false, reasonCode: "expired" } as const);
    return owner.respond(activeId, requestId, choice, options);
  }

  async function respondQuestion(requestId: string, response: ChatQuestionResponse) {
    const question = visit.question;
    if (current.current !== visit || !question || question.requestId !== requestId || visit.answering === question)
      throw new Error("Question unavailable");
    visit.answering = question;
    try {
      await api.respondChatQuestion(requestId, response);
      settle(visit, requestId);
    } finally {
      if (visit.answering === question) visit.answering = undefined;
    }
  }

  return { endTurn, replayRequest, respondPermission, setPermissionNote, setPermissionDenialOpen, respondQuestion };
}
