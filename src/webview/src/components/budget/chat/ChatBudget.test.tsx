// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import type { BudgetApi, BudgetChange, BudgetSummary, BudgetTarget } from "../../../../../shared/budgetIpc";
import { createT } from "../../../lib/i18n";
import { AppShell } from "../../AppShell";
import { ChatView } from "../../ChatView";
import { BudgetProvider } from "../state/BudgetProvider";

const t = createT("zh-CN");
const session = { kind: "session", id: "chat-a" } as const;
const first = { id: "reply", role: "assistant" as const, createdAt: 1, parts: [{ type: "text" as const, text: "Reply" }] };
const amount = "0.002";

function summary(target: BudgetTarget): BudgetSummary {
  return {
    target, since: 100, policy: { warnAt: 0.002, stopAt: 0.004 }, amount,
    pending: 0, unknown: 0, acknowledged: 0, priced: 1, revision: 2, warned: true,
  };
}

function sample() {
  let dispatch!: (change: BudgetChange) => void;
  const get = vi.fn<BudgetApi["getBudget"]>().mockImplementation(async target => ({
    ok: true, budget: summary(target),
  }));
  const send = vi.fn();
  const manage = vi.fn();
  const off = vi.fn();
  const client: BudgetApi = {
    getBudget: get,
    updateBudget: vi.fn(),
    onBudgetChanged: vi.fn(cb => { dispatch = cb; return off; }),
  };
  function chat(id?: string, cost = true) {
    return <BudgetProvider client={client}>
      <ChatView t={t} messages={cost ? [first] : []} sessionTitle={id === "chat-a" ? "One" : "Two"}
        sessionId={id} streaming={false} settings={null} question={null}
        onPatchSettings={vi.fn()} onSend={send} onStop={vi.fn()} onEditResend={vi.fn()}
        onPermissionRespond={vi.fn()} onQuestionRespond={vi.fn()}
        activity={{ todos: { done: 0, total: 0 }, runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false } }}
        runsDetail={{ running: [], finished: [] }} turnStartedAt={0} onOpenDockTab={vi.fn()}
        onManageModels={manage} cost={cost ? {
          totalTurns: 1, pricedTurns: 1, amount: 0.004,
          turns: [{ messageId: "reply", amount: 0.004, status: "priced" }],
        } : undefined} />
    </BudgetProvider>;
  }
  return { chat, send, manage, client, get, off, change: (event: BudgetChange) => act(async () => dispatch(event)) };
}

beforeAll(() => {
  Element.prototype.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
});
afterEach(cleanup);

it("历史估算与预算独立，两个入口打开同一会话，未创建会话不查询", async () => {
  const s = sample();
  const ui = render(s.chat(undefined, false));
  expect(s.get).not.toHaveBeenCalled();
  expect(screen.queryByTestId("budget-status")).toBeNull();
  ui.rerender(s.chat("chat-a", false));
  await waitFor(() => expect(screen.getByTestId("budget-status")).toHaveTextContent(amount));
  expect(screen.queryByTestId("budget-summary")).toBeNull();
  ui.rerender(s.chat("chat-a"));
  expect(screen.getByTestId("chat-cost-total")).toHaveTextContent("0.004");
  for (const entry of ["budget-status", "budget-summary"]) {
    const trigger = screen.getByTestId(entry);
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByTestId("budget-dialog");
    expect(await within(dialog).findByText("One")).toBeVisible();
    expect(within(dialog).getByTestId("budget-amount")).toHaveTextContent(amount);
    fireEvent.click(within(dialog).getByTestId("budget-cancel"));
    await waitFor(() => expect(screen.queryByTestId("budget-dialog")).toBeNull());
  }
  expect(s.send).not.toHaveBeenCalled();
  expect(s.client.updateBudget).not.toHaveBeenCalled();
  expect(s.get.mock.calls.every(([target]) => target.kind === "session" && target.id === "chat-a")).toBe(true);
});

it("提醒只属于当前会话，通知不能抢走光标、清空草稿或重新发送", async () => {
  const s = sample();
  const ui = render(s.chat("chat-a"));
  await waitFor(() => expect(screen.getByTestId("budget-status")).toHaveTextContent(amount));
  const input = screen.getByRole("textbox");
  input.focus();
  fireEvent.change(input, { target: { value: "Draft" } });
  await s.change({ target: { kind: "session", id: "chat-b" }, event: "warning" });
  expect(screen.queryByTestId("budget-notice")).toBeNull();
  await s.change({ target: session, event: "warning" });
  const notice = await screen.findByTestId("budget-notice");
  expect(notice).toHaveTextContent("提醒金额");
  expect(input).toHaveFocus();
  expect(input).toHaveValue("Draft");
  fireEvent.click(within(notice).getByRole("button", { name: "关闭预算提示" }));
  expect(screen.queryByTestId("budget-notice")).toBeNull();
  expect(screen.getByTestId("budget-status")).toHaveFocus();
  await s.change({ target: session, event: "blocked", reason: "price" });
  fireEvent.click(within(await screen.findByTestId("budget-notice")).getByRole("button", { name: t("cost.manageModels") }));
  expect(s.manage).toHaveBeenCalledOnce();
  expect(input).toHaveValue("Draft");
  expect(s.send).not.toHaveBeenCalled();
  ui.unmount();
  expect(s.off).toHaveBeenCalledOnce();
});

it("切换会话会收起旧预算，旧读数和通知不会出现在另一会话", async () => {
  const s = sample();
  const ui = render(s.chat("chat-a"));
  await waitFor(() => expect(screen.getByTestId("budget-status")).toHaveTextContent(amount));
  fireEvent.click(screen.getByTestId("budget-status"));
  await screen.findByTestId("budget-dialog");
  s.get.mockResolvedValue({ ok: false, reason: "missing" });
  ui.rerender(s.chat("chat-b"));
  expect(screen.queryByTestId("budget-dialog")).toBeNull();
  await s.change({ target: session, event: "blocked", reason: "limit" });
  expect(screen.queryByTestId("budget-notice")).toBeNull();
  expect(screen.getByTestId("budget-status")).not.toHaveTextContent(amount);
});

it("从预算确认按钮连续按键或双击不会送出原会话草稿", () => {
  const send = vi.fn();
  const shell = (dialog: boolean) => <AppShell titleBar={() => null} main={() => (
    <textarea defaultValue="Keep this draft." onKeyDown={send} />
  )} overlay={dialog ? <div role="dialog" data-budget-dialog=""><button>Confirm</button></div> : null}
    sidebar={null} onOpenSearch={send} onOpenWorkspace={send} onNewSession={send} />;
  const view = render(shell(true));
  const confirm = screen.getByRole("button", { name: "Confirm" });
  fireEvent.keyDown(confirm, { key: "Enter" });
  view.rerender(shell(false));
  const field = screen.getByRole("textbox");
  fireEvent.keyDown(field, { key: "Enter", repeat: true });
  expect(send).not.toHaveBeenCalled();
  fireEvent.keyUp(field, { key: "Enter" });
  fireEvent.keyDown(field, { key: "Enter" });
  expect(send).toHaveBeenCalledOnce();
  view.rerender(shell(true));
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }), { detail: 1 });
  view.rerender(shell(false));
  expect(fireEvent.click(field, { detail: 2 })).toBe(false);
  expect(fireEvent.click(field, { detail: 1 })).toBe(true);
});

it.each(["查看预算", "关闭预算提示"])("未打开弹层时外部撤下聚焦的%s，回到同会话草稿", async (label) => {
  const s = sample();
  render(s.chat("chat-a"));
  await waitFor(() => expect(screen.getByTestId("budget-status")).toHaveTextContent(amount));
  const input = screen.getByRole("textbox");
  fireEvent.change(input, { target: { value: "Keep this draft" } });
  await s.change({ target: session, event: "blocked", reason: "limit" });
  within(await screen.findByTestId("budget-notice")).getByRole("button", { name: label }).focus();
  await s.change({ target: session, event: "changed" });
  expect(screen.queryByTestId("budget-notice")).toBeNull();
  expect(input).toHaveFocus();
  expect(input).toHaveValue("Keep this draft");
  expect(s.send).not.toHaveBeenCalled();
});

it("未打开弹层但焦点已移走，外部撤下预算提示不能抢回焦点", async () => {
  const s = sample();
  render(s.chat("chat-a"));
  const status = screen.getByTestId("budget-status");
  await waitFor(() => expect(status).toHaveTextContent(amount));
  await s.change({ target: session, event: "blocked", reason: "limit" });
  within(await screen.findByTestId("budget-notice")).getByRole("button", { name: "查看预算" }).focus();
  status.focus();
  await s.change({ target: session, event: "changed" });
  expect(screen.queryByTestId("budget-notice")).toBeNull();
  expect(status).toHaveFocus();
});

it("通知入口在面板打开期间撤下，关闭后焦点回到同一会话的预算按钮", async () => {
  const s = sample();
  render(s.chat("chat-a"));
  const status = screen.getByTestId("budget-status");
  await waitFor(() => expect(status).toHaveTextContent(amount));
  await s.change({ target: session, event: "blocked", reason: "limit" });
  const open = within(await screen.findByTestId("budget-notice")).getByRole("button", { name: "查看预算" });
  open.focus();
  fireEvent.click(open);
  await screen.findByTestId("budget-dialog");
  await s.change({ target: session, event: "changed" });
  expect(open).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId("budget-cancel"));
  await waitFor(() => expect(status).toHaveFocus());
  expect(s.send).not.toHaveBeenCalled();
});

it("关闭提醒后按住确认键或继续双击不会触发下一控件", async () => {
  const s = sample();
  render(<AppShell titleBar={() => null} sidebar={null} main={() => s.chat("chat-a")}
    onOpenSearch={vi.fn()} onNewSession={vi.fn()} />);
  const status = screen.getByTestId("budget-status");
  await waitFor(() => expect(status).toHaveTextContent(amount));
  await s.change({ target: session, event: "warning" });
  const dismiss = screen.getByRole("button", { name: "关闭预算提示" });
  fireEvent.keyDown(dismiss, { key: "Enter" });
  fireEvent.click(dismiss);
  expect(status).toHaveFocus();
  expect(fireEvent.keyDown(status, { key: "Enter", repeat: true })).toBe(false);
  fireEvent.keyUp(status, { key: "Enter" });
  expect(fireEvent.keyDown(status, { key: "Enter" })).toBe(true);
  fireEvent.keyUp(status, { key: "Enter" });
  await s.change({ target: session, event: "blocked", reason: "limit" });
  fireEvent.click(screen.getByRole("button", { name: "关闭预算提示" }), { detail: 1 });
  expect(fireEvent.click(status, { detail: 2 })).toBe(false);
  expect(screen.queryByTestId("budget-dialog")).toBeNull();
  fireEvent.click(status, { detail: 1 });
  expect(await screen.findByTestId("budget-dialog")).toBeVisible();
});
