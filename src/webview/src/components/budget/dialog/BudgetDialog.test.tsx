// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BudgetApi, BudgetChange, BudgetResult, BudgetSummary } from "../../../../../shared/budgetIpc";
import { createT } from "../../../lib/i18n";
import { ActiveRateContext } from "../chat/activeRates";
import type { BudgetSubject } from "../contracts";
import { BudgetProvider } from "../state/BudgetProvider";
import { BudgetDialog } from "./BudgetDialog";

const target = { kind: "session", id: "session" } as const;
const related = { kind: "background" } as const;
const base: BudgetSummary = {
  target, revision: 3, since: 10, amount: "0.002", policy: { warnAt: 0.002, stopAt: 0.004 },
  priced: 1, pending: 0, unknown: 0, acknowledged: 0, warned: true,
};
const gap: BudgetSummary = { ...base, unknown: 2, acknowledged: 1, blocked: "unknown" };
const subject: BudgetSubject = { name: "Current chat", target };
const field = (key: string) => document.querySelector<HTMLInputElement>('[data-budget-field="' + key + '"]')!;
const btn = (name: string) => screen.getByTestId("budget-" + name);
const click = (name: string) => fireEvent.click(btn(name));
const edit = (key: string, value: string) => fireEvent.change(field(key), { target: { value } });
const switcher = (name: string) => screen.getByRole("switch", { name });
const esc = () => fireEvent.keyDown(document.activeElement!, { key: "Escape" });

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function mount(initial = base, props: { subject?: BudgetSubject; rates?: "free" | "missing" } = {}) {
  let record = initial;
  let notify!: (change: BudgetChange) => void;
  const get = vi.fn<BudgetApi["getBudget"]>().mockImplementation(async scope => ({
    ok: true, budget: scope.kind === record.target.kind ? record : { ...base, target: scope, amount: "0.001" },
  }));
  const update = vi.fn<BudgetApi["updateBudget"]>().mockImplementation(async request => {
    record = { ...record, target: request.target, revision: record.revision + 1, policy: request.policy };
    if (request.action === "acknowledge") record = { ...record, acknowledged: record.unknown, blocked: undefined };
    if (request.action === "reset") record = { ...record, since: 99, priced: 0, unknown: 0, acknowledged: 0, amount: "0", blocked: undefined };
    return { ok: true, budget: record };
  });
  const client: BudgetApi = { getBudget: get, updateBudget: update, onBudgetChanged(fn) { notify = fn; return () => {}; } };
  const onClose = vi.fn();
  const manage = vi.fn();
  const view = render(<BudgetProvider client={client}><ActiveRateContext.Provider value={props.rates}>
    <BudgetDialog t={createT("en-US")} subject={props.subject ?? subject} onClose={onClose} onManageModels={manage} />
  </ActiveRateContext.Provider></BudgetProvider>);
  return {
    get, update, onClose, manage, ...view,
    change: (next: BudgetSummary, event: BudgetChange = { target: next.target, event: "changed" }) =>
      act(async () => { record = next; notify(event); }),
  };
}

describe("单层预算面板", () => {
  it("开关、零停止、错误定位与只提交允许的字段", async () => {
    const s = mount({ ...base, since: 0, revision: 0, priced: 0, amount: "0", policy: { warnAt: null, stopAt: null }, warned: false });
    await screen.findByText("Budget not enabled");
    expect(switcher("Enable cost warning")).toHaveFocus();
    expect(btn("save")).toBeDisabled();
    fireEvent.click(switcher("Enable stop limit"));
    expect(field("stopAt")).toHaveFocus();
    edit("stopAt", "0");
    expect(screen.getByText(/With a zero limit/)).toBeVisible();
    fireEvent.click(switcher("Enable cost warning"));
    edit("warnAt", "2");
    click("save");
    expect(field("warnAt")).toHaveFocus();
    expect(field("warnAt")).toHaveAccessibleDescription("The warning amount must be lower than the stop amount.");
    fireEvent.click(switcher("Enable cost warning"));
    click("save");
    await waitFor(() => expect(s.onClose).toHaveBeenCalledOnce());
    expect(s.update).toHaveBeenCalledWith({ target, expectedRevision: 0, policy: { warnAt: null, stopAt: 0 } });
  });

  it("待结算可调阈值，确认缺口和新周期均锁定，保留全部未计价次数", async () => {
    const s = mount({ ...gap, pending: 1 });
    expect(await screen.findByText("1/3 calls priced")).toBeVisible();
    expect(btn("pending")).toHaveTextContent("1 pending");
    expect(btn("acknowledge")).toBeDisabled();
    expect(btn("reset")).toBeDisabled();
    edit("stopAt", ".003");
    expect(btn("save")).toBeEnabled();
    click("undo");
    await s.change({ ...gap, revision: 4 });
    click("acknowledge");
    expect(btn("cancel")).toHaveFocus();
    expect(screen.getByText(/acknowledging 1 unpriced/)).toBeVisible();
    click("confirm");
    await screen.findByText("2 acknowledged");
    expect(s.update).toHaveBeenCalledWith({ target, expectedRevision: 4, policy: base.policy, action: "acknowledge" });
    expect(screen.getByText("2 unpriced")).toBeVisible();
    click("reset");
    expect(btn("cancel")).toHaveFocus();
    click("confirm");
    await screen.findByText("New cycle started");
    expect(s.update).toHaveBeenLastCalledWith({ target, expectedRevision: 5, policy: base.policy, action: "reset" });
    expect(btn("amount")).toHaveTextContent("0");
    expect(s.onClose).not.toHaveBeenCalled();
  });

  it("移除停止必须确认，Esc 逐层退出，放弃时不保存", async () => {
    const s = mount();
    await screen.findByTestId("budget-amount");
    fireEvent.click(switcher("Enable stop limit"));
    click("save");
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Remove the stop limit?");
    expect(btn("cancel")).toHaveFocus();
    esc();
    expect(btn("save")).toHaveFocus();
    esc();
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Discard unsaved changes?");
    expect(btn("cancel")).toHaveFocus();
    click("discard");
    expect(s.onClose).toHaveBeenCalledOnce();
    expect(s.update).not.toHaveBeenCalled();
  });

  it("关联预算同层打开，返回时保留原稿和焦点，版本变化须先核对再保存", async () => {
    const s = mount(base, { subject: { ...subject, related: { target: related, name: "Shared" } } });
    await screen.findByTestId("budget-amount");
    edit("stopAt", ".005");
    click("related");
    await screen.findByText("0.001");
    expect(switcher("Enable cost warning")).toHaveFocus();
    expect(s.get.mock.calls.filter(([scope]) => scope.kind === "background")).toHaveLength(1);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    await s.change({ ...base, revision: 4, policy: { warnAt: 0.002, stopAt: 0.007 } });
    click("cancel");
    expect(btn("related")).toHaveFocus();
    expect(field("stopAt")).toHaveValue(".005");
    click("compare");
    expect(btn("keep")).toHaveFocus();
    click("keep");
    expect(s.update).not.toHaveBeenCalled();
    click("save");
    await waitFor(() => expect(s.onClose).toHaveBeenCalledOnce());
    expect(s.update).toHaveBeenCalledWith({ target, expectedRevision: 4, policy: { warnAt: 0.002, stopAt: 0.005 } });
  });

  it("确认过程中预算变动撤回旧确认，不能直接写入", async () => {
    const s = mount(gap);
    await screen.findByTestId("budget-amount");
    click("acknowledge");
    await s.change({ ...gap, revision: 4, pending: 1 });
    expect(screen.queryByTestId("budget-confirm")).toBeNull();
    expect(btn("compare")).toHaveFocus();
    click("compare");
    click("latest");
    expect(btn("acknowledge")).toBeDisabled();
    expect(s.update).not.toHaveBeenCalled();
  });

  it("原生关闭时明确核对两份脏稿，取消归焦，确认后才通知窗口关闭", async () => {
    let request!: (id: number) => void;
    const confirm = vi.fn(async (_id: number) => {});
    vi.stubGlobal("innocencecode", {
      onAutomationCloseRequested(fn: typeof request) { request = fn; return () => {}; },
      watchAutomationDraft: async () => {}, confirmAutomationClose: confirm,
    });
    const s = mount(base, { subject: { ...subject, related: { target: related, name: "Shared" } } });
    await screen.findByTestId("budget-amount");
    edit("warnAt", "0.003");
    click("related");
    await screen.findByText("0.001");
    edit("stopAt", "0.1");
    field("stopAt").focus();
    act(() => request(42));
    expect(screen.getByRole("dialog")).toHaveTextContent("Current chat");
    expect(screen.getByRole("dialog")).toHaveTextContent("Shared");
    click("cancel");
    expect(field("stopAt")).toHaveFocus();
    expect(confirm).not.toHaveBeenCalled();
    act(() => request(45));
    click("discard");
    expect(confirm).toHaveBeenCalledExactlyOnceWith(45);
    expect(s.onClose).toHaveBeenCalledOnce();
    expect(s.update).not.toHaveBeenCalled();
  });

  it("保存结果不明时可重新读取，读取失败保留金额且不主动提交", async () => {
    const s = mount();
    await screen.findByTestId("budget-amount");
    s.update.mockRejectedValueOnce(new Error("sensitive"));
    edit("stopAt", ".0045");
    click("save");
    expect(await screen.findByRole("alert")).not.toHaveTextContent("sensitive");
    s.get.mockResolvedValueOnce({ ok: false, reason: "storage" });
    click("retry");
    await screen.findByText(/Budget unavailable/);
    expect(field("stopAt")).toHaveValue(".0045");
    click("retry");
    await screen.findByTestId("budget-amount");
    expect(field("stopAt")).toHaveValue(".0045");
    expect(s.update).toHaveBeenCalledOnce();
  });

  it("保存期间锁定，保留错误输入；过期主动重读，不重发", async () => {
    const s = mount();
    let fail!: (reply: BudgetResult) => void;
    s.update.mockImplementationOnce(() => new Promise(resolve => { fail = resolve; }));
    await screen.findByTestId("budget-amount");
    edit("stopAt", "2");
    click("save");
    expect(screen.getByRole("dialog")).toHaveFocus();
    expect(field("stopAt")).toBeDisabled();
    esc();
    expect(s.onClose).not.toHaveBeenCalled();
    s.get.mockResolvedValueOnce({ ok: true, budget: { ...base, revision: 5, amount: "0.004" } });
    await act(async () => fail({ ok: false, reason: "stale" }));
    expect(field("stopAt")).toHaveValue("2");
    click("compare");
    click("latest");
    expect(field("stopAt")).toHaveValue("0.004");
    expect(s.update).toHaveBeenCalledOnce();
  });

  it("零价、已超额与实际被阻止分开，缺价提示才能转模型管理", async () => {
    const over: BudgetSummary = { ...base, amount: "1", blocked: "limit" };
    const s = mount(over, { rates: "free" });
    await screen.findByText("Stop limit exceeded");
    expect(screen.getByText(/All three model rates/)).toBeVisible();
    expect(screen.queryByText("Model call blocked")).toBeNull();
    expect(screen.getByRole("meter")).toHaveAttribute("aria-valuenow", "100");
    await s.change(over, { target, event: "blocked", reason: "storage" });
    expect(screen.queryByText("Model call blocked")).toBeNull();
    expect(screen.getByText(/Cost records are temporarily unavailable/)).toBeVisible();
    await s.change(over, { target, event: "blocked", reason: "price" });
    click("manage");
    expect(s.manage).toHaveBeenCalledOnce();
    expect(s.onClose).toHaveBeenCalledOnce();
  });

  it("提醒模式显示缺价后果但不宣称拦截，原生退出不能沿用管理模型的放弃动作", async () => {
    let request!: (id: number) => void;
    const confirm = vi.fn(async (_id: number) => {});
    vi.stubGlobal("innocencecode", {
      onAutomationCloseRequested(fn: typeof request) { request = fn; return () => {}; },
      watchAutomationDraft: async () => {}, confirmAutomationClose: confirm,
    });
    const s = mount({ ...base, policy: { warnAt: 1, stopAt: null }, warned: false }, { rates: "missing" });
    await screen.findByTestId("budget-amount");
    expect(screen.queryByRole("meter")).toBeNull();
    expect(screen.queryByText("Model call blocked")).toBeNull();
    expect(screen.getByText(/Warning-only mode/)).toBeVisible();
    edit("warnAt", ".5");
    click("manage");
    expect(s.manage).not.toHaveBeenCalled();
    expect(btn("cancel")).toHaveFocus();
    act(() => request(45));
    click("discard");
    expect(confirm).toHaveBeenCalledExactlyOnceWith(45);
    expect(s.manage).not.toHaveBeenCalled();
    expect(s.update).not.toHaveBeenCalled();
  });

  it("移除停止提交仅阈值，双击和重复按键不会二次更新", async () => {
    const s = mount();
    await screen.findByTestId("budget-amount");
    fireEvent.click(switcher("Enable stop limit"));
    click("save");
    const button = btn("confirm");
    fireEvent.click(button, { detail: 2 });
    expect(fireEvent.keyDown(button, { key: "Enter", repeat: true })).toBe(false);
    expect(s.update).not.toHaveBeenCalled();
    fireEvent.click(button, { detail: 1 });
    fireEvent.click(button, { detail: 2 });
    await waitFor(() => expect(s.onClose).toHaveBeenCalledOnce());
    expect(s.update).toHaveBeenCalledExactlyOnceWith({ target, expectedRevision: 3, policy: { warnAt: 0.002, stopAt: null } });
  });

  it("异步重查不移除编辑框或丢焦，新版本比较期间再有更新需重新核对", async () => {
    const s = mount();
    await screen.findByTestId("budget-amount");
    const input = field("stopAt");
    input.focus();
    edit("stopAt", "0.000000001");
    let done!: (result: BudgetResult) => void;
    s.get.mockImplementationOnce(() => new Promise(resolve => { done = resolve; }));
    await s.change(base);
    expect(input).toHaveFocus();
    expect(btn("save")).toBeDisabled();
    await act(async () => done({ ok: true, budget: { ...base, revision: 4 } }));
    expect(input).toHaveFocus();
    click("compare");
    await s.change({ ...base, revision: 5 });
    expect(btn("compare")).toHaveFocus();
    expect(field("stopAt")).toHaveValue("0.000000001");
    expect(s.update).not.toHaveBeenCalled();
  });

  it("读取目标不存在只提供关闭，不显示旧账目", async () => {
    const s = mount();
    await screen.findByTestId("budget-amount");
    s.get.mockResolvedValueOnce({ ok: false, reason: "missing" });
    await s.change(base);
    expect(screen.queryByTestId("budget-save")).toBeNull();
    expect(screen.queryByTestId("budget-retry")).toBeNull();
    expect(screen.queryByTestId("budget-amount")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent("no longer available");
    click("cancel");
    expect(s.onClose).toHaveBeenCalledOnce();
  });
});
