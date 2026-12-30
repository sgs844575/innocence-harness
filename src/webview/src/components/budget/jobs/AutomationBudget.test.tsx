// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationDefinition } from "../../../../../shared/automationIpc";
import type { BudgetApi, BudgetChange, BudgetTarget } from "../../../../../shared/budgetIpc";
import { createT } from "../../../lib/i18n";
import { AutomationView } from "../../AutomationView";
import { BudgetProvider } from "../state/BudgetProvider";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const definition: AutomationDefinition = {
  id: "one", targetSessionId: "chat", name: "Check", enabled: true, createdAt: 1, updatedAt: 2,
  candidate: { trigger: { kind: "manual", expression: "Once" }, constraints: [], reviewSummary: "Check files",
    actions: [{ kind: "review", command: "Review." }] },
};
const chat = { id: "chat", title: "Notes", workspaceRoot: "D:/Project", messageCount: 1, createdAt: 1, updatedAt: 5 };
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const trial = "Test run · Check";
const scope = (kind: string) => screen.getByRole("dialog").querySelector<HTMLButtonElement>(
  'button[data-budget-scope="' + kind + '"]');
const pressEscape = () => fireEvent.keyDown(document, { key: "Escape" });

function setup(items: AutomationDefinition[] = [definition]) {
  let notify!: (change: BudgetChange) => void;
  let updated!: (id: string) => void;
  const read = vi.fn(async (target: BudgetTarget) => ({ ok: true as const, budget: {
    target, amount: target.kind === "automation" ? "0.01234" : "0.0003", since: 1,
    policy: { warnAt: null, stopAt: 0.05 }, revision: 3, pending: 0, warned: false, unknown: 0, acknowledged: 0, priced: 1,
  } }));
  const client: BudgetApi = {
    getBudget: read, updateBudget: vi.fn(), onBudgetChanged: (cb) => { notify = cb; return vi.fn(); },
  };
  const bridge = {
    listAutomations: vi.fn().mockResolvedValue(items), listSessions: vi.fn().mockResolvedValue([chat]),
    runAutomationOnce: vi.fn().mockResolvedValue({ status: "completed" }),
    automationHistory: vi.fn().mockResolvedValue([]), onAutomationsChanged: (cb: typeof updated) => { updated = cb; return vi.fn(); },
    getAutomationTarget: vi.fn().mockResolvedValue({ sessionId: "chat", createdAt: 1,
      workspaceRoot: "D:/Actual", routeId: "main", taskId: "", workspaceId: "opaque" }),
  };
  const onManageModels = vi.fn();
  vi.stubGlobal("innocencecode", bridge);
  render(<BudgetProvider client={client}>
    <AutomationView t={createT("en-US")} onBack={vi.fn()} onManageModels={onManageModels} />
  </BudgetProvider>);
  return { ...bridge, read, onManageModels, changed: () => act(async () => updated(definition.id)),
    notify: (message: BudgetChange) => act(async () => notify(message)) };
}

describe("自动化预算入口", () => {
  it("进入长清单不预读任何费用，只打开选中的定义", async () => {
    const bridge = setup(Array.from({ length: 23 }, (_, i) => ({ ...definition, id: "task" + i, name: "Job " + i })));
    expect(await screen.findAllByRole("listitem")).toHaveLength(23);
    expect(bridge.read).not.toHaveBeenCalled();
    const trigger = button("Automation budget · Job 4");
    trigger.focus();
    fireEvent.click(trigger);
    await waitFor(() => expect(bridge.read).toHaveBeenCalledWith({ kind: "automation", id: "task4" }));
    expect(bridge.read.mock.calls.every(([target]) => target.kind === "session" || target.kind === "automation" && target.id === "task4"))
      .toBe(true);
    pressEscape();
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
  });

  it("试运行确认显示两个金额；预算原路返回且保留选中的临时目标", async () => {
    const bridge = setup([{ ...definition, targetSessionId: undefined }]);
    fireEvent.click(await screen.findByRole("button", { name: trial }));
    await waitFor(() => expect(scope("automation")).toBeVisible());
    expect(bridge.read).not.toHaveBeenCalledWith({ kind: "session", id: "chat" });
    expect(scope("session")).toBeNull();
    fireEvent.click(button("Chat for this run · Check"));
    fireEvent.click(await screen.findByRole("button", { name: /Project · chat · Notes/ }));
    await waitFor(() => expect(scope("session")).toHaveTextContent("0.0003"));
    expect(scope("automation")).toHaveTextContent("0.01234");
    expect(screen.getByRole("dialog")).toHaveTextContent("Do not add their totals.");
    fireEvent.click(scope("session")!);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Run once" })).toBeNull();
    pressEscape();
    await waitFor(() => expect(scope("session")).toHaveFocus());
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
    expect(button("Chat for this run · Check")).toHaveTextContent("Notes");
    await waitFor(() => expect(button("Run once")).toBeEnabled());
    fireEvent.click(button("Run once"));
    expect(bridge.runAutomationOnce).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      id: "one", sessionId: "chat", testRun: true, expectedTarget: expect.objectContaining({ workspaceRoot: "D:/Actual" }),
    }));
    expect(await screen.findByText("This run has ended. Project · chat · Notes")).toBeVisible();
  });

  it("历史页的试运行在查看预算时版本改变，返回不会提交旧确认", async () => {
    const bridge = setup();
    fireEvent.click(await screen.findByRole("button", { name: "Run history · Check" }));
    fireEvent.click(button("Test run"));
    await waitFor(() => expect(button("Run once")).toBeEnabled());
    fireEvent.click(scope("automation")!);
    bridge.listAutomations.mockResolvedValue([{ ...definition, updatedAt: 3 }]);
    await bridge.changed();
    pressEscape();
    await waitFor(() => expect(button("Run once")).toBeDisabled());
    expect(screen.getByRole("alert")).toHaveTextContent("This automation changed");
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
  });

  it("真实来源只提示对应定义上的启动前或启动后拦截", async () => {
    const bridge = setup([definition, { ...definition, id: "second" }]);
    const [row, peer] = (await screen.findAllByRole("listitem")).map((node) => within(node));
    await bridge.notify({ event: "limit", target: { kind: "automation", id: "one" } });
    expect(row!.queryByText(/Did not start/)).toBeNull();
    await bridge.notify({ event: "blocked", target: { kind: "session", id: "chat" }, reason: "limit",
      source: { kind: "automation", id: "one", sessionId: "chat", started: false } });
    expect(await row!.findByText(/Did not start/)).toBeVisible();
    expect(peer!.queryByText(/Did not start/)).toBeNull();
    await bridge.notify({ event: "blocked", target: { kind: "automation", id: "one" }, reason: "unknown",
      source: { kind: "automation", id: "one", sessionId: "chat", started: true } });
    expect(await row!.findByText(/This run counts/)).toBeVisible();
    expect(peer!.queryByText(/This run counts/)).toBeNull();
  });

  it("试运行核对中切到缺价模型管理时不残留弹层，不启动任务", async () => {
    const bridge = setup();
    fireEvent.click(await screen.findByRole("button", { name: trial }));
    await waitFor(() => expect(button("Run once")).toBeEnabled());
    await bridge.notify({ event: "blocked", reason: "price", target: { kind: "session", id: "chat" },
      source: { kind: "automation", id: "one", sessionId: "chat", started: false } });
    fireEvent.click(scope("session")!);
    fireEvent.click(await screen.findByTestId("budget-manage"));
    expect(bridge.onManageModels).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
  });

  it("目标预算重读完成前禁用提交，保留展开的核对配置与焦点", async () => {
    const bridge = setup();
    fireEvent.click(await screen.findByRole("button", { name: trial }));
    await waitFor(() => expect(button("Run once")).toBeEnabled());
    const preview = screen.getByText("Preview");
    fireEvent.click(preview);
    preview.focus();
    const current = await bridge.read({ kind: "session", id: "chat" });
    let finish!: () => void;
    bridge.read.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve(current); }));
    await bridge.notify({ event: "changed", target: { kind: "session", id: "chat" } });
    expect(button("Run once")).toBeDisabled();
    expect(preview).toHaveFocus();
    expect(screen.getByText("Review.")).toBeVisible();
    await act(async () => finish());
    expect(button("Run once")).toBeEnabled();
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
  });
});

it.each([false, true])("拦截提示撤下后关闭预算，焦点回同一任务入口或历史返回按钮，历史页=%s", async history => {
  const bridge = setup();
  const entry = await screen.findByRole("button", { name: "Run history · Check" });
  if (history) fireEvent.click(entry);
  const target = { kind: "automation", id: "one" } as const;
  await bridge.notify({ event: "blocked", target, reason: "limit",
    source: { kind: "automation", id: "one", sessionId: "chat", started: true } });
  const view = await screen.findByRole("button", { name: "View" });
  view.focus();
  fireEvent.click(view);
  await screen.findByTestId("budget-amount");
  await bridge.notify({ event: "changed", target });
  expect(view).not.toBeInTheDocument();
  pressEscape();
  const restored = button(history ? "Back to automations" : "Automation budget · Check");
  await waitFor(() => expect(restored).toHaveFocus());
  expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
});
