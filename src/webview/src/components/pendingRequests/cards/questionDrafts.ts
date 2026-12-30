import type { ChatQuestionEvent, ChatQuestionResponse, ChatQuestionSettledEvent } from "../../../../../shared/ipc";

type Identity = Pick<ChatQuestionEvent, "sessionId" | "requestId">;
export type QuestionResponder = (requestId: string, response: ChatQuestionResponse) => void | Promise<void>;
interface Draft {
  phase: "editing" | "saving" | "failed" | "done";
  selections: Record<number, string[]>;
}

const keyOf = ({ sessionId, requestId }: Identity) => JSON.stringify([sessionId, requestId]);

function draftEntry(requestId: string) {
  let draft: Draft = { phase: "editing", selections: {} };
  const listeners = new Set<() => void>();
  return {
    requestId,
    snapshot: () => draft,
    idle: () => listeners.size === 0,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    change(next: Draft) {
      draft = next;
      for (const notify of listeners) notify();
    },
  };
}

/** 窗口内仅持有每张真实问题卡的选项和在途状态。关闭后旧回执不能重新登记。 */
export function createQuestionDrafts() {
  const drafts = new Map<string, ReturnType<typeof draftEntry>>();

  function retire(key: string) {
    const entry = drafts.get(key);
    drafts.delete(key);
    entry?.change({ phase: "done", selections: {} });
  }

  function settle({ sessionId, requestId }: ChatQuestionSettledEvent) {
    if (sessionId !== undefined) return retire(keyOf({ sessionId, requestId }));
    // 旧窗口事件只有全局请求编号，不从当前会话推断归属。
    for (const [key, entry] of drafts) {
      if (entry.requestId === requestId) retire(key);
    }
  }

  function card(request: ChatQuestionEvent) {
    const key = keyOf(request);
    const entry = drafts.get(key) ?? draftEntry(request.requestId);
    drafts.set(key, entry);
    const editable = () => {
      const { phase } = entry.snapshot();
      return drafts.get(key) === entry && (phase === "editing" || phase === "failed");
    };
    function release() {
      if (entry.idle() && entry.snapshot().phase === "done" && drafts.get(key) === entry) drafts.delete(key);
    }
    function subscribe(listener: () => void) {
      const off = entry.subscribe(listener);
      return () => { off(); release(); };
    }
    function toggle(index: number, label: string) {
      const question = request.questions[index];
      if (!editable() || !question?.options.some(option => option.label === label)) return;
      const { selections } = entry.snapshot();
      const current = selections[index] ?? [];
      const next = !question.multiSelect ? [label] : current.includes(label)
        ? current.filter(item => item !== label) : [...current, label];
      entry.change({ phase: "editing", selections: { ...selections, [index]: next } });
    }
    const answered = () => request.questions.length > 0 && request.questions.every((question, index) => {
      const labels = entry.snapshot().selections[index] ?? [];
      return labels.length > 0 && (question.multiSelect || labels.length === 1)
        && labels.every(label => question.options.some(option => option.label === label));
    });
    async function respond(send: QuestionResponder, skip = false) {
      if (!editable() || (!skip && !answered())) return;
      const { selections } = entry.snapshot();
      const response: ChatQuestionResponse = skip ? null : {
        answers: request.questions.map(({ question }, i) => ({ question, answers: [...selections[i]] })),
      };
      entry.change({ phase: "saving", selections });
      try {
        await send(request.requestId, response);
        if (drafts.get(key) === entry) entry.change({ phase: "done", selections: {} });
        release();
      } catch {
        if (drafts.get(key) === entry) entry.change({ phase: "failed", selections });
      }
    }
    return { snapshot: entry.snapshot, subscribe, toggle, answered, respond };
  }

  return { card, settle };
}
