import { describe, expect, it, vi } from "vitest";
import type { ChatQuestionEvent } from "../../../../../shared/ipc";
import { createQuestionDrafts } from "./questionDrafts";

const first: ChatQuestionEvent = {
  sessionId: "one", requestId: "q", messageId: "reply", toolName: "ask_user",
  questions: [
    { question: "One?", options: [{ label: "A" }, { label: "B" }] },
    { question: "Two?", options: [{ label: "X" }, { label: "Y" }], multiSelect: true },
  ],
};

describe("活跃问题卡草稿", () => {
  it("旧式落定仅按全局请求编号回收，其他问题的选择仍在", () => {
    const owner = createQuestionDrafts();
    const peer = { ...first, sessionId: "another", requestId: "another" };
    const original = owner.card(first);
    original.toggle(0, "A");
    owner.card(peer).toggle(0, "B");
    owner.settle({ requestId: first.requestId });
    expect(original.snapshot()).toEqual({ phase: "done", selections: {} });
    expect(owner.card(first).snapshot().selections).toEqual({});
    expect(owner.card(peer).snapshot().selections).toEqual({ 0: ["B"] });
  });

  it("单选替换，多选切换，未答全不能发出，忽略未列出的选项", async () => {
    const draft = createQuestionDrafts().card(first);
    const respond = vi.fn();
    draft.toggle(0, "A");
    draft.toggle(0, "B");
    draft.toggle(1, "unknown");
    await draft.respond(respond);
    expect(respond).not.toHaveBeenCalled();
    draft.toggle(1, "X");
    draft.toggle(1, "Y");
    draft.toggle(1, "Y");
    await draft.respond(respond);
    expect(respond).toHaveBeenCalledWith("q", { answers: [
      { question: "One?", answers: ["B"] }, { question: "Two?", answers: ["X"] },
    ] });
    await draft.respond(respond, true);
    expect(respond).toHaveBeenCalledOnce();
  });

  it("离开再返回时共享原请求的锁和选择，错误后仅显式重试", async () => {
    const owner = createQuestionDrafts();
    const draft = owner.card(first);
    const again = owner.card({ ...first });
    let reject!: (e: Error) => void;
    const send = vi.fn().mockImplementationOnce(() => new Promise((_r, fail) => { reject = fail; }));
    draft.toggle(0, "A");
    draft.toggle(1, "Y");
    const pending = draft.respond(send);
    expect(again.snapshot().phase).toBe("saving");
    again.toggle(0, "B");
    await again.respond(send, true);
    reject(new Error("private"));
    await pending;
    expect(send).toHaveBeenCalledOnce();
    expect(again.snapshot()).toEqual({ phase: "failed", selections: { 0: ["A"], 1: ["Y"] } });
    await again.respond(send, true);
    expect(send).toHaveBeenLastCalledWith("q", null);
    expect(again.snapshot().phase).toBe("done");
  });

  it("同编号不同会话互不影响，撤下后的旧操作和回执不能修改新草稿", async () => {
    const owner = createQuestionDrafts();
    const draft = owner.card(first);
    const peer = owner.card({ ...first, sessionId: "two" });
    let reject!: (e: Error) => void;
    const respond = vi.fn().mockImplementationOnce(() => new Promise((_r, fail) => { reject = fail; }));
    peer.toggle(0, "B");
    const pending = draft.respond(respond, true);
    owner.settle(first);
    const next = owner.card(first);
    next.toggle(0, "A");
    reject(new Error("late"));
    await pending;
    await draft.respond(respond, true);
    expect(next.snapshot()).toEqual({ phase: "editing", selections: { 0: ["A"] } });
    expect(peer.snapshot().selections).toEqual({ 0: ["B"] });
    expect(respond).toHaveBeenCalledOnce();
  });
});
