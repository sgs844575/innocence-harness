// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatQuestionEvent, InnocenceCodeApi, PermissionResult } from "../../../../../shared/ipc";
import type { PendingRequestItem } from "../../../../../shared/pendingRequestsIpc";
import { createT } from "../../../lib/i18n";
import { AppShell } from "../../AppShell";
import { AuxChatView } from "../../AuxChatView";
import { QuestionCard } from "../../QuestionCard";
import { PendingCardContext, type PendingCards } from "../context";
import { QuestionDraftProvider } from "./QuestionDraftProvider";

const t = (key: string) => key;
const button = (name: string) => screen.getByRole("button", { name });
const context: PendingCards = {
  ready: false, items: [], open: vi.fn(), arrived: vi.fn(), unavailable: vi.fn(), dismiss: vi.fn(),
};
const previousScroll = Element.prototype.scrollIntoView;
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Element.prototype.scrollIntoView = previousScroll;
});

async function drawer(translate = t) {
  vi.stubGlobal("innerWidth", 480);
  const target: PendingRequestItem = {
    sessionId: "aux", requestId: "r", title: "Side", source: "main", surface: "aux",
    serial: 10, archived: false, kind: "permission",
  };
  const subscribe = () => () => {};
  const respond = vi.fn<InnocenceCodeApi["respondChatPermission"]>();
  const preview = vi.fn<InnocenceCodeApi["previewPermissionRule"]>(async (_id, kind) => ({
    ok: true, project: "Workspace", file: "config.json", kind, spec: "Read(docs/item)", path: "docs/item", token: "proof",
  }));
  const close = vi.fn();
  const bridge: Partial<InnocenceCodeApi> = {
    listMessages: async () => [], listPendingQuestions: async () => [], queryContextUsage: async () => null,
    listAgentModes: async () => [], respondChatPermission: respond, previewPermissionRule: preview,
    chatPendingPermissions: async () => [{
      sessionId: target.sessionId, requestId: target.requestId, messageId: "round", toolName: "Read", args: {},
      resource: { kind: "path", action: "read", scope: "docs/item" },
    }],
    onChatDelta: subscribe, onChatThinking: subscribe, onChatDone: subscribe, onChatTool: subscribe,
    onChatError: subscribe, onChatContextUsage: subscribe, onChatPermission: subscribe, onChatQuestion: subscribe,
    onChatQuestionSettled: subscribe, onChatPermissionSettled: subscribe, onPluginsChanged: subscribe,
  };
  vi.stubGlobal("innocencecode", bridge);
  render(
    <PendingCardContext.Provider value={{ ...context, target, items: [target], ready: true }}>
      <AppShell titleBar={() => null} sidebar={null} main={() => null} onNewSession={vi.fn()} onOpenSearch={vi.fn()}
        dockOpen onCloseRequestDrawer={close}
        dock={<AuxChatView t={translate} sessionId="aux" settings={null} onPatchSettings={vi.fn()} onError={vi.fn()} />} />
    </PendingCardContext.Provider>,
  );
  const card = await screen.findByRole("alertdialog");
  expect(screen.getByTestId("dock-drawer")).toContainElement(card);
  expect(card).toHaveFocus();
  return { card, close, respond, preview };
}

describe("辅助抽屉的审批卡", () => {
  it("键盘进入规则预览并切换方向后，第一次 Esc 只退出预览，第二次才收起抽屉", async () => {
    const { card, close, respond } = await drawer();
    async function enter(name: string) {
      const control = button(name);
      control.focus();
      fireEvent.keyDown(control, { key: "Enter" });
      await act(async () => fireEvent.click(control));
      fireEvent.keyUp(document.activeElement!, { key: "Enter" });
      expect(card).toHaveFocus();
    }
    await enter("permission.card.previewRule");
    await enter("permission.card.deny");
    expect(button("permission.card.saveDeny")).toBeVisible();
    await enter("permission.card.ruleAllow");
    expect(button("permission.card.saveAllow")).toBeVisible();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(close).not.toHaveBeenCalled();
    expect(card).toHaveAttribute("data-sub", "base");
    expect(button("permission.card.previewRule")).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
    expect(respond).not.toHaveBeenCalled();
  });

  it("基本状态的 Esc 关闭抽屉，输入法和长按不关闭，也不发送决定", async () => {
    const { card, close, respond } = await drawer();
    fireEvent.keyDown(card, { key: "Escape", isComposing: true });
    fireEvent.keyDown(card, { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(card, { key: "Escape", repeat: true });
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(card, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
    expect(respond).not.toHaveBeenCalled();
  });

  it("规则预览和拒绝附注各只退出一层，编辑时的输入法与连发按键不触发取消", async () => {
    const { card, close, respond } = await drawer();
    fireEvent.click(button("permission.card.previewRule"));
    expect(card).toHaveAttribute("data-sub", "preview");
    fireEvent.keyDown(card, { key: "Escape" });
    expect(card).toHaveAttribute("data-sub", "base");
    fireEvent.click(button("permission.card.deny"));
    const note = screen.getByRole("textbox", { name: "permission.card.reasonLabel" });
    fireEvent.change(note, { target: { value: "Keep the note." } });
    fireEvent.keyDown(note, { key: "Escape", isComposing: true });
    fireEvent.keyDown(note, { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(note, { key: "Escape", repeat: true });
    expect(card).toHaveAttribute("data-sub", "deny");
    expect(note).toHaveValue("Keep the note.");
    fireEvent.keyDown(note, { key: "Escape" });
    expect(card).toHaveAttribute("data-sub", "base");
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(button("permission.card.deny"), { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
    expect(respond).not.toHaveBeenCalled();
  });

  it("正在提交时保留抽屉，失败回到基本状态后可关闭", async () => {
    const { card, close, respond } = await drawer();
    let finish!: (reply: PermissionResult) => void;
    respond.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(button("permission.card.allow"));
    expect(card).toHaveAttribute("aria-busy", "true");
    fireEvent.keyDown(card, { key: "Escape" });
    expect(close).not.toHaveBeenCalled();
    await act(async () => finish({ ok: false, reasonCode: "writeFailed" }));
    fireEvent.keyDown(card, { key: "Escape" });
    expect(close).toHaveBeenCalledOnce();
    expect(respond).toHaveBeenCalledOnce();
  });

  it("审批卡外壳不翻页，拒绝慢失败时焦点留在原卡并滚动到错误说明", async () => {
    const { card, respond } = await drawer();
    const scroll = Element.prototype.scrollIntoView = vi.fn();
    for (const key of [" ", "Enter"]) expect(fireEvent.keyDown(card, { key })).toBe(false);
    const deny = button("permission.card.deny");
    expect(fireEvent.keyDown(deny, { key: "Enter" })).toBe(true);
    deny.focus();
    fireEvent.click(deny);
    const note = screen.getByRole("textbox", { name: "permission.card.reasonLabel" });
    expect(note).toHaveFocus();
    expect(scroll.mock.contexts.at(-1)).toBe(note);
    expect(fireEvent.keyDown(note, { key: " " })).toBe(true);
    fireEvent.change(note, { target: { value: "Please check." } });
    let finish!: (reply: PermissionResult) => void;
    respond.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const confirm = button("permission.card.deny");
    confirm.focus();
    fireEvent.click(confirm);
    expect(card).toHaveFocus();
    await act(async () => finish({ ok: false, reasonCode: "writeFailed" }));
    expect(card).toHaveFocus();
    expect(note).toHaveValue("Please check.");
    expect(scroll.mock.contexts.at(-1)).toBe(screen.getByRole("alert"));
    expect(scroll).toHaveBeenLastCalledWith(expect.objectContaining({ block: "nearest" }));
    expect(respond).toHaveBeenCalledOnce();
  });
});

const request: ChatQuestionEvent = {
  sessionId: "first", requestId: "question", messageId: "reply", toolName: "ask_user",
  questions: [{ question: "Choose one", options: [{ label: "A" }, { label: "B" }] }],
};

describe.each(["zh-CN", "en-US"])("原卡保存项目权限规则 %s", locale => {
  const text = createT(locale);
  async function open(kind: "allow" | "deny") {
    const ui = await drawer(text);
    fireEvent.click(button(text("permission.card.previewRule")));
    fireEvent.click(button(text(kind === "allow" ? "permission.card.ruleAllow" : "permission.card.deny")));
    expect(ui.preview).toHaveBeenCalledExactlyOnceWith("r", kind);
    const save = await screen.findByRole("button", {
      name: text(kind === "allow" ? "permission.card.saveAllow" : "permission.card.saveDeny"),
    });
    expect(ui.respond).not.toHaveBeenCalled();
    return { ...ui, save };
  }

  it.each([
    ["allow", "", "savedAllow"], ["deny", "", "savedDeny"], ["deny", "Please verify.", "savedDenyNote"],
  ] as const)("点击预览后的 %s 操作按实际保存结果显示回执，附注 %s", async (kind, note, receipt) => {
    const { respond, save } = await open(kind);
    if (note) fireEvent.change(screen.getByRole("textbox", { name: text("permission.card.reasonLabel") }),
      { target: { value: note } });
    respond.mockResolvedValueOnce({ ok: true });
    await act(async () => fireEvent.click(save));
    expect(respond).toHaveBeenCalledExactlyOnceWith("r", kind, { save: { token: "proof" }, ...(note && { note }) });
    expect(screen.getByText(text("permission.receipt." + receipt))).toHaveAttribute("role", "status");
    expect(screen.queryByText(text(kind === "allow" ? "pending.card.allowed" : "pending.card.denied"))).toBeNull();
  });

  it.each([false, true])("保存失败不显示成功，只在用户选择回退后展示单次允许，缺少回执 %s", async missing => {
    const { respond, save } = await open("allow");
    respond.mockResolvedValueOnce(missing ? undefined : { ok: false, reasonCode: "writeFailed" });
    await act(async () => fireEvent.click(save));
    expect(screen.getByRole("alert")).toHaveTextContent(text("permission.card.saveFailed"));
    expect(screen.queryByText(text("permission.receipt.savedAllow"))).toBeNull();
    expect(screen.queryByText(text("pending.card.allowed"))).toBeNull();
    respond.mockResolvedValueOnce({ ok: true });
    await act(async () => fireEvent.click(button(text("permission.card.allow"))));
    expect(respond).toHaveBeenLastCalledWith("r", "allow", undefined);
    expect(screen.getByText(text("pending.card.allowed"))).toHaveAttribute("role", "status");
    expect(screen.queryByText(text("permission.receipt.savedAllow"))).toBeNull();
  });
});

it.each([false, true])("问答错误行进入可见区，但不抢走另一个控件的焦点，主动离开=%s", async away => {
  vi.stubGlobal("innerWidth", 390);
  const scroll = Element.prototype.scrollIntoView = vi.fn();
  let fail!: () => void;
  const respond = vi.fn(() => new Promise<void>((_resolve, reject) => { fail = () => reject(new Error("private")); }));
  render(<>
    <QuestionCard t={t} request={request} onRespond={respond} />
    <button type="button">Other</button>
  </>);
  const card = screen.getByRole("alertdialog");
  card.focus();
  expect(fireEvent.keyDown(card, { key: " " })).toBe(false);
  expect(fireEvent.keyDown(card, { key: "Enter" })).toBe(false);
  fireEvent.click(button("A"));
  const submit = button("question.card.submit");
  submit.focus();
  fireEvent.click(submit);
  expect(card).toHaveFocus();
  if (away) button("Other").focus();
  scroll.mockClear();
  await act(async () => fail());
  const error = screen.getByRole("alert");
  expect(button("A")).toHaveAttribute("aria-pressed", "true");
  expect(away ? button("Other") : card).toHaveFocus();
  if (away) expect(scroll).not.toHaveBeenCalled();
  else {
    expect(scroll.mock.contexts.at(-1)).toBe(error);
    expect(scroll).toHaveBeenLastCalledWith(expect.objectContaining({ block: "nearest" }));
  }
  expect(respond).toHaveBeenCalledOnce();
});

describe("离开问题卡后的草稿", () => {
  it.each(["legacy", "failed", "between"] as const)("清单状态为 %s 时只在收到落定后移除对应草稿", async mode => {
    const off = vi.fn();
    const listen = vi.fn<InnocenceCodeApi["onChatQuestionSettled"]>(() => off);
    vi.stubGlobal("innocencecode", { onChatQuestionSettled: listen });
    const answer = vi.fn().mockRejectedValue(new Error("private"));
    function draw(current?: ChatQuestionEvent) {
      const pending = mode === "legacy" ? undefined : { ...context, ready: mode === "between" };
      return <PendingCardContext.Provider value={pending}>
        <QuestionDraftProvider>
          {current && <QuestionCard t={t} request={current} onRespond={answer} />}
        </QuestionDraftProvider>
      </PendingCardContext.Provider>;
    }
    const page = render(draw(request));
    fireEvent.click(button("A"));
    if (mode === "failed") {
      await act(async () => fireEvent.click(button("question.card.submit")));
      expect(screen.getByRole("alert")).toHaveTextContent("pending.card.replyError");
    }
    page.rerender(draw());
    expect(listen).toHaveBeenCalledOnce();
    const settled = listen.mock.calls[0][0];
    act(() => {
      settled({ ...request, sessionId: "another" });
      settled({ requestId: "unrelated" });
    });
    page.rerender(draw(request));
    expect(button("A")).toHaveAttribute("aria-pressed", "true");
    page.rerender(draw());
    act(() => settled(mode === "legacy" ? { requestId: request.requestId } : request));
    page.rerender(draw(request));
    expect(button("A")).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(listen).toHaveBeenCalledOnce();
    page.unmount();
    expect(off).toHaveBeenCalledOnce();
  });
});
