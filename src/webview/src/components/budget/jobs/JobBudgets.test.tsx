// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { BudgetApi, BudgetChange, BudgetTarget } from "../../../../../shared/budgetIpc";
import { createT } from "../../../lib/i18n";
import { BudgetProvider, useBudget } from "../state/BudgetProvider";
import { BackgroundReceipt } from "./BackgroundContents";
import { useAutomationBudgetActions, useTrialBudgets } from "./AutomationBudgetActions";

afterEach(cleanup);

const t = createT("zh-CN");
const task = {
  id: "job", name: "Check", enabled: true, createdAt: 1, updatedAt: 4, targetSessionId: "chat",
  candidate: { trigger: { kind: "manual" as const, expression: "Once" },
    actions: [{ kind: "review" as const, command: "Review changes." }], constraints: [], reviewSummary: "Check files" },
};
const target = { value: "chat", chatName: "Notes", project: "Project", label: "Notes", title: "Notes", createdAt: 1, generation: 1 };
const noop = () => {};
function setup() {
  let notify!: (message: BudgetChange) => void;
  const read = vi.fn<BudgetApi["getBudget"]>().mockImplementation(async (target: BudgetTarget) => ({
    ok: true, budget: { target, amount: "0.000002", since: 1, revision: 1, warned: false,
      policy: { warnAt: null, stopAt: 0.001 }, pending: 0, unknown: 0, acknowledged: 0, priced: 1 },
  }));
  const client: BudgetApi = {
    getBudget: read, updateBudget: vi.fn(), onBudgetChanged: (callback) => { notify = callback; return noop; },
  };
  return { client, read, notify: (change: BudgetChange) => act(async () => notify(change)) };
}

function Receipt() {
  return <BackgroundReceipt t={t} receipt={{ sessionId: "chat", jobId: "job", status: "working" }}
    shared={useBudget({ kind: "background" })} session={useBudget({ kind: "session", id: "chat" })}
    background={{ target: { kind: "background" }, name: t("budget.jobs.shared") }} open={noop} name="Notes" />;
}

it("共用预算被其他会话阻止时不串到本次回执，存储异常不能声称调用未发出", async () => {
  const bridge = setup();
  render(<BudgetProvider client={bridge.client}><Receipt /></BudgetProvider>);
  await waitFor(() => expect(screen.getAllByText(/0.000002/)).toHaveLength(2));
  await bridge.notify({ event: "blocked", target: { kind: "background" }, reason: "limit",
    source: { kind: "background", sessionId: "another" } });
  expect(screen.queryByRole("alert")).toBeNull();
  await bridge.notify({ event: "blocked", target: { kind: "background" }, reason: "storage",
    source: { kind: "background", sessionId: "chat" } });
  expect(screen.getByRole("alert")).toHaveTextContent("无法确认费用登记");
  expect(screen.getByRole("alert")).not.toHaveTextContent("未发出");
  expect(bridge.read.mock.calls.every(([target]) => target.kind === "background" ||
    target.kind === "session" && target.id === "chat")).toBe(true);
});

function Trial() {
  const view = useAutomationBudgetActions(t, task, [target], noop);
  const budgets = useTrialBudgets(t, task, target, noop);
  return <>{view?.notice}{budgets?.links}<button type="button" disabled={!budgets?.ready}
    onClick={budgets?.submitted}>Run</button></>;
}

it("用户真正提交后清除该任务上次的拦截，后续本次真实事件仍可显示", async () => {
  const bridge = setup();
  render(<BudgetProvider client={bridge.client}><Trial /></BudgetProvider>);
  const run = screen.getByRole("button", { name: "Run" });
  await waitFor(() => expect(run).toBeEnabled());
  await bridge.notify({ event: "blocked", target: { kind: "session", id: "chat" }, reason: "price",
    source: { kind: "automation", id: "job", sessionId: "chat", started: false } });
  expect(screen.getByRole("alert")).toHaveTextContent("未启动，不占次数");
  fireEvent.click(run);
  expect(screen.queryByRole("alert")).toBeNull();
  await bridge.notify({ event: "blocked", target: { kind: "automation", id: "job" }, reason: "unknown",
    source: { kind: "automation", id: "job", sessionId: "chat", started: true } });
  expect(screen.getByRole("alert")).toHaveTextContent("本次已计次");
});

it("核对失败不能跳过预算检查发起真实运行", async () => {
  const bridge = setup();
  bridge.read.mockResolvedValueOnce({ ok: false, reason: "storage" });
  render(<BudgetProvider client={bridge.client}><Trial /></BudgetProvider>);
  await waitFor(() => expect(screen.getAllByText(/0.000002/)).toHaveLength(1));
  expect(screen.getByRole("button", { name: "Run" })).toBeDisabled();
});
