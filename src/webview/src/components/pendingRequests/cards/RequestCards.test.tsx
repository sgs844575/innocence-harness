// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ChatPermissionEvent, ChatQuestionEvent, InnocenceCodeApi } from "../../../../../shared/ipc";
import type { PendingRequestItem } from "../../../../../shared/pendingRequestsIpc";
import { createComposerDrafts } from "../../../state/composerDrafts";
import { ChatView } from "../../ChatView";
import { AuxChatView } from "../../AuxChatView";
import { PendingCardContext, type PendingCards } from "../context";
import { QuestionDraftProvider } from "./QuestionDraftProvider";

const t = (key: string) => key;
const item = (serial: number, kind: PendingRequestItem["kind"] = "permission"): PendingRequestItem => ({
  serial, kind, sessionId: "main", requestId: "r" + serial, source: "subagent", childId: "worker",
  surface: "chat", archived: false, title: "Same name",
});
const permission = (row: PendingRequestItem): ChatPermissionEvent => ({
  sessionId: row.sessionId, messageId: "round", requestId: row.requestId, args: {}, toolName: "Read",
  resource: { kind: "path", action: "read", scope: "docs/item" },
});
const question = (row: PendingRequestItem): ChatQuestionEvent => ({
  sessionId: row.sessionId, messageId: "round", requestId: row.requestId, toolName: "ask_user",
  kind: row.kind === "authorization" ? "authorization" : "question",
  questions: Array.from({ length: 4 }, (_, i) => ({
    question: "Question " + i, options: [{ label: "First " + i }, { label: "Second " + i }], multiSelect: i === 0,
  })),
});
const rows = [item(1), item(2), item(3, "question")];
const cards = (target?: PendingRequestItem): PendingCards => ({
  ready: true, items: rows, target, open: vi.fn(), arrived: vi.fn(), unavailable: vi.fn(), dismiss: vi.fn(),
});

type ChatProps = Parameters<typeof ChatView>[0];
const setup = (initial?: PendingRequestItem, props?: Partial<ChatProps>) => {
  const context = cards(initial);
  const approve = vi.fn();
  const answer = vi.fn();
  const draw = (extra: Partial<ChatProps> = {}, changes?: Partial<PendingCards>) => (
    <PendingCardContext.Provider value={{ ...context, ...changes }}>
      <QuestionDraftProvider>
        <ChatView t={t} messages={[]} sessionId="main" pendingPermissions={rows.slice(0, 2).map(permission)}
          question={question(rows[2])} onPermissionRespond={approve} onQuestionRespond={answer}
          streaming settings={null} onPatchSettings={vi.fn()} onSend={vi.fn()} onEditResend={vi.fn()}
          onStop={vi.fn()} onOpenDockTab={vi.fn()} runsDetail={{ running: [], finished: [] }} turnStartedAt={0}
          activity={{ todos: { done: 0, total: 0 }, runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false } }}
          {...props} {...extra} />
      </QuestionDraftProvider>
    </PendingCardContext.Provider>
  );
  const view = render(draw());
  return { ...context, approve, answer, render: (...args: Parameters<typeof draw>) => view.rerender(draw(...args)) };
};

const byName = (name: string) => screen.getByRole("button", { name });
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.scrollTo = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("原卡定位", () => {
  it("同名同工具仅定位被选中的原卡容器，按住回车和连击不能放行，手动选择仍走原端口", async () => {
    const chat = setup(rows[1]);
    const cards = screen.getAllByRole("alertdialog");
    expect(cards).toHaveLength(3);
    expect(cards[1]).toHaveFocus();
    expect(cards[1]).toHaveAttribute("data-request-id", "r2");
    expect(cards[1]).toHaveAttribute("data-request-serial", "2");
    expect(cards[1]).toHaveAccessibleName(/R02/);
    expect(cards[1]).toHaveTextContent("pending.source.subagent");
    expect(chat.arrived).toHaveBeenCalledOnce();
    expect(chat.arrived).toHaveBeenCalledWith(expect.objectContaining({ serial: 2, requestId: "r2" }));
    const allow = within(cards[1]).getByRole("button", { name: "permission.card.allow" });
    expect(fireEvent.keyDown(allow, { key: "Enter", repeat: true })).toBe(false);
    fireEvent.click(allow, { detail: 2 });
    expect(chat.approve).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(allow, { detail: 1 }); });
    expect(chat.approve).toHaveBeenCalledWith("r2", "allow");
    expect(chat.answer).not.toHaveBeenCalled();
  });

  it("新卡和同一定位的后续重渲染不抢焦点，目标撤下时保留返回入口且不得误代邻项", () => {
    const chat = setup();
    const input = screen.getByPlaceholderText("chat.placeholder.followUp");
    input.focus();
    fireEvent.change(input, { target: { value: "Keep this." } });
    chat.render();
    expect(input).toHaveFocus();
    expect(chat.arrived).not.toHaveBeenCalled();
    chat.render({}, { target: rows[0] });
    expect(screen.getAllByRole("alertdialog")[0]).toHaveFocus();
    input.focus();
    chat.render({}, { target: rows[0] });
    expect(input).toHaveFocus();
    chat.render({}, { target: rows[0], items: rows.slice(1) });
    expect(screen.getAllByRole("alertdialog")).toHaveLength(2);
    expect(chat.unavailable).not.toHaveBeenCalled();
    expect(input).toHaveValue("Keep this.");
    fireEvent.click(screen.getByTestId("pending-request-back"));
    expect(chat.open).toHaveBeenCalledOnce();
    expect(chat.approve).not.toHaveBeenCalled();
  });

  it("聚合序号或同号卡类型不一致时拒绝聚焦", () => {
    const chat = setup({ ...rows[1], serial: 82 });
    expect(chat.unavailable).toHaveBeenCalledOnce();
    expect(chat.arrived).not.toHaveBeenCalled();
    chat.render({}, { target: { ...rows[2], kind: "authorization" } });
    expect(chat.unavailable).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(document.body);
  });

  it("原请求撤下后只恢复一次焦点，不在再次渲染时抢回", () => {
    const chat = setup(rows[0]);
    const remaining = { items: rows.slice(1) };
    chat.render({}, remaining);
    const back = screen.getByTestId("pending-request-back");
    expect(back).toHaveFocus();
    back.blur();
    chat.render({}, remaining);
    expect(back).not.toHaveFocus();
  });

  it("原卡有明确来源证据且与目标路由矛盾时，不聚焦同名请求", () => {
    const chat = setup(rows[0], { pendingPermissions: [
      { ...permission(rows[0]), origin: { kind: "subagent", childId: "another" } },
    ] });
    expect(chat.arrived).not.toHaveBeenCalled();
    expect(chat.unavailable).toHaveBeenCalledOnce();
  });

  it("等待原卡回放过程中改选后，旧读取不能夺回焦点或报错", async () => {
    let finish!: () => void;
    const replay = vi.fn(() => new Promise<void>(done => { finish = done; }));
    const chat = setup(rows[2], { question: null, onReplayRequest: replay });
    expect(replay).toHaveBeenCalledOnce();
    expect(chat.unavailable).not.toHaveBeenCalled();
    chat.render({}, { target: rows[0] });
    await act(async () => finish());
    expect(chat.arrived).toHaveBeenCalledOnce();
    expect(chat.unavailable).not.toHaveBeenCalled();
    expect(screen.getAllByRole("alertdialog")[0]).toHaveFocus();
  });

  it("补读后依然没有原卡时只报告一次不可用", async () => {
    const chat = setup(rows[2], { question: null, onReplayRequest: vi.fn().mockResolvedValue(undefined) });
    await waitFor(() => expect(chat.unavailable).toHaveBeenCalledOnce());
    chat.render();
    expect(chat.unavailable).toHaveBeenCalledOnce();
    expect(chat.arrived).not.toHaveBeenCalled();
  });

  it("拒绝提交失败保留原因并明确提示，不带诊断，不能长按确认", async () => {
    const chat = setup(rows[1]);
    chat.approve.mockRejectedValueOnce(new Error("private"));
    const request = within(screen.getAllByRole("alertdialog")[1]);
    fireEvent.click(request.getByRole("button", { name: "permission.card.deny" }));
    const input = request.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Please verify." } });
    await act(async () => fireEvent.click(request.getByRole("button", { name: "permission.card.deny" })));
    expect(request.getByRole("alert")).toHaveTextContent("pending.card.replyError");
    expect(input).toHaveValue("Please verify.");
    expect(chat.approve).toHaveBeenCalledWith("r2", "deny", { note: "Please verify." });
  });

  it("四个问题只属于一张卡，切换会话后留稿，失败后允许显式重试或跳过", async () => {
    const chat = setup(rows[2]);
    expect(screen.getByTestId("question-card")).toHaveFocus();
    for (let index = 0; index < 4; index++) {
      expect(byName("question.card.submit")).toBeDisabled();
      fireEvent.click(byName("First " + index));
    }
    fireEvent.click(byName("Second 0"));
    chat.render({ sessionId: "other", question: null, pendingPermissions: [] }, { target: undefined });
    chat.render({}, { target: rows[2], ready: false, items: [] });
    expect(byName("Second 0")).toHaveAttribute("aria-pressed", "true");
    chat.render();
    let fail!: () => void;
    chat.answer.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new Error("private")); }));
    fireEvent.click(byName("question.card.submit"));
    expect(byName("question.card.skip")).toBeDisabled();
    expect(byName("First 0")).toBeDisabled();
    fireEvent.click(byName("question.card.skip"));
    await act(async () => fail());
    expect(chat.answer).toHaveBeenCalledExactlyOnceWith("r3", { answers: Array.from({ length: 4 }, (_, i) => ({
      question: "Question " + i, answers: i ? ["First " + i] : ["First 0", "Second 0"],
    })) });
    expect(screen.getByRole("alert")).toHaveTextContent("pending.card.replyError");
    expect(byName("Second 0")).toHaveAttribute("aria-pressed", "true");
    await act(async () => fireEvent.click(byName("question.card.skip")));
    expect(chat.answer).toHaveBeenLastCalledWith("r3", null);
    expect(screen.queryByTestId("question-card")).toBeNull();
    expect(screen.getByTestId("pending-request-back")).toBeVisible();
  });
});

it("辅助会话通过原端口显示授权卡，不会自动授权或打开链接，移除后保留输入", async () => {
  const target: PendingRequestItem = { ...item(6, "authorization"), sessionId: "aux", surface: "aux", source: "unknown" };
  const data = { ...question(target), questions: [{ question: "Authorize?", options: [{ label: "Yes" }, { label: "No" }] }] };
  const respondChatQuestion = vi.fn().mockResolvedValue(undefined);
  const openExternal = vi.fn();
  const listen = () => () => {};
  const bridge: Partial<InnocenceCodeApi> = {
    listMessages: async () => [], listPendingQuestions: async () => [data], chatPendingPermissions: async () => [],
    queryContextUsage: async () => null, respondChatQuestion, onChatDelta: listen, onChatThinking: listen, onChatDone: listen,
    onChatTool: listen, onChatError: listen, onChatContextUsage: listen, onChatPermission: listen, onChatQuestion: listen,
    onChatQuestionSettled: listen, onChatPermissionSettled: listen, listAgentModes: async () => [],
    onPluginsChanged: listen,
  };
  vi.stubGlobal("innocencecode", { ...bridge, openExternal });
  const context = { ...cards(target), items: [target] };
  const drafts = createComposerDrafts();
  const draw = () => <PendingCardContext.Provider value={context}>
    <QuestionDraftProvider>
      <AuxChatView t={t} sessionId="aux" composerDrafts={drafts} settings={null} onPatchSettings={vi.fn()} onError={vi.fn()} />
    </QuestionDraftProvider>
  </PendingCardContext.Provider>;
  const view = render(draw());
  const card = await screen.findByTestId("question-card");
  expect(card).toHaveFocus();
  expect(card).toHaveTextContent("R06");
  expect(card).toHaveTextContent("pending.source.aux");
  expect(context.unavailable).not.toHaveBeenCalled();
  expect(respondChatQuestion).not.toHaveBeenCalled();
  expect(openExternal).not.toHaveBeenCalled();
  const text = screen.getByPlaceholderText("chat.placeholder.followUp");
  fireEvent.change(text, { target: { value: "Continue later." } });
  fireEvent.click(byName("Yes"));
  await act(async () => fireEvent.click(byName("question.card.submit")));
  expect(respondChatQuestion).toHaveBeenCalledExactlyOnceWith("r6", { answers: [{ question: "Authorize?", answers: ["Yes"] }] });
  expect(screen.queryByTestId("question-card")).toBeNull();
  expect(text).toHaveValue("Continue later.");
  view.unmount();
  render(draw());
  expect(screen.getByPlaceholderText("chat.placeholder.followUp")).toHaveValue("Continue later.");
});
