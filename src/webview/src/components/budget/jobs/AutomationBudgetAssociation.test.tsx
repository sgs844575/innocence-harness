// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationDefinition } from "../../../../../shared/automationIpc";
import type { BudgetApi, BudgetChange, BudgetTarget } from "../../../../../shared/budgetIpc";
import type { Session } from "../../../../../shared/ipc";
import { createT } from "../../../lib/i18n";
import { AutomationView } from "../../AutomationView";
import { BudgetProvider } from "../state/BudgetProvider";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const first: Session = {
  id: "session-old", title: "Same", createdAt: 5, updatedAt: 8, messageCount: 1, workspaceRoot: "D:/Project",
};
const second = { ...first, id: "session-new", createdAt: 9 };
const original: AutomationDefinition = {
  id: "run", createdAt: 1, updatedAt: 2, name: "Check", enabled: true, targetSessionId: first.id,
  candidate: { actions: [{ kind: "review", command: "Review changes." }], constraints: [],
    trigger: { kind: "manual", expression: "Once" }, reviewSummary: "Check files" },
};
const moved = { ...original, targetSessionId: second.id, updatedAt: 3 };
const identity = { id: original.id, createdAt: 1, updatedAt: 2 };
const expected = { ...identity, targetSessionId: first.id };
const session = { id: first.id, createdAt: first.createdAt };
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const control = (key: string) => screen.getByTestId("budget-" + key);
const click = (key: string) => fireEvent.click(control(key));
const input = () => document.querySelector<HTMLInputElement>('[data-budget-field="stopAt"]')!;
const change = (value: string) => fireEvent.change(input(), { target: { value } });
const lost = () => expect(screen.getByRole("alert")).toHaveTextContent("Reopen the budget");

function setup(item: AutomationDefinition = original) {
  let list!: (id: string) => void;
  let chats!: (rows: Session[]) => void;
  let sidebar!: (next: { archived: Record<string, boolean> }) => void;
  let notice!: (change: BudgetChange) => void;
  const account = (target: BudgetTarget) => ({
    target, revision: 4, amount: "0", since: 1, priced: 0, pending: 0, unknown: 0, acknowledged: 0,
    warned: false, policy: { warnAt: null, stopAt: 1 },
  });
  const update = vi.fn<BudgetApi["updateBudget"]>().mockImplementation(async ({ target, policy }) =>
    ({ ok: true, budget: { ...account(target), policy, revision: 5 } }));
  const client: BudgetApi = {
    updateBudget: update, getBudget: vi.fn(async (target: BudgetTarget) => ({ ok: true as const, budget: account(target) })),
    onBudgetChanged: cb => { notice = cb; return vi.fn(); },
  };
  const api = {
    listSessions: vi.fn().mockResolvedValue([first, second]),
    listAutomations: vi.fn().mockResolvedValue([item]),
    onAutomationsChanged: (cb: typeof list) => { list = cb; return vi.fn(); },
    onSessionsChanged: (cb: typeof chats) => { chats = cb; return vi.fn(); },
    onSidebarChanged: (cb: typeof sidebar) => { sidebar = cb; return vi.fn(); },
    runAutomationOnce: vi.fn(), getAutomationTarget: vi.fn().mockResolvedValue({ sessionId: first.id, createdAt: first.createdAt,
      workspaceRoot: "D:/Project", workspaceId: "workspace", routeId: "main", taskId: "" }),
  };
  vi.stubGlobal("innocencecode", api);
  render(<BudgetProvider client={client}>
    <AutomationView t={createT("en-US")} onBack={vi.fn()} />
  </BudgetProvider>);
  return { ...api, update, notify: (event: BudgetChange) => act(async () => notice(event)),
    change: (rows: AutomationDefinition[]) => act(async () => {
      api.listAutomations.mockResolvedValue(rows);
      list(item.id);
    }),
    refresh: () => act(() => list(item.id)),
    replace: (rows: Session[]) => act(() => chats(rows)),
    archive: () => act(() => {
      sidebar({ archived: { [first.id]: true } });
      sidebar({ archived: {} });
    }),
  };
}

async function fromList() {
  fireEvent.click(await screen.findByRole("button", { name: "Automation budget · Check" }));
  await screen.findByTestId("budget-amount");
}

async function fromTrial(temporary: boolean, scope: "session" | "automation") {
  fireEvent.click(await screen.findByRole("button", { name: "Test run · Check" }));
  if (temporary) {
    fireEvent.click(button("Chat for this run · Check"));
    fireEvent.click(await screen.findByRole("button", { name: /Project · -old · Same/ }));
  }
  await waitFor(() => expect(button("Run once")).toBeEnabled());
  fireEvent.click(screen.getByRole("dialog").querySelector('[data-budget-scope="' + scope + '"]')!);
  await screen.findByTestId("budget-amount");
}

describe("自动化预算关联", () => {
  it("定义与关联写入携带不同的核验字段，显示项目与会话编号", async () => {
    const bridge = setup();
    await fromList();
    expect(control("related")).toHaveTextContent("Project · -old · Same");
    change("2");
    click("related");
    expect(screen.getByRole("dialog")).toHaveTextContent("Project · -old · Same");
    change("3");
    click("save");
    await waitFor(() => expect(control("related")).toHaveFocus());
    expect(bridge.update).toHaveBeenNthCalledWith(1, {
      target: { kind: "session", id: first.id }, expectedRevision: 4, expectedAutomation: { ...expected, session },
      policy: { warnAt: null, stopAt: 3 },
    });
    expect(input()).toHaveValue("2");
    click("save");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(bridge.update).toHaveBeenNthCalledWith(2, {
      target: { kind: "automation", id: original.id }, expectedRevision: 4, expectedAutomation: expected,
      policy: { warnAt: null, stopAt: 2 },
    });
  });

  it("定义改绑同名会话后，保留输入但不能查看旧关联或写入新目标", async () => {
    const bridge = setup();
    await fromList();
    change("2");
    await bridge.change([moved]);
    lost();
    expect(screen.queryByTestId("budget-related")).toBeNull();
    expect(input()).toHaveValue("2");
    expect(input()).toBeDisabled();
    expect(control("cancel")).toHaveFocus();
    click("cancel");
    expect(control("cancel")).toHaveFocus();
    click("cancel");
    expect(input()).toHaveValue("2");
    click("cancel");
    click("discard");
    await fromList();
    expect(input()).toHaveValue("1");
    expect(control("related")).toHaveTextContent("Project · -new · Same");
    expect(bridge.update).not.toHaveBeenCalled();
  });

  it.each(["moved", "deleted", "replaced", "invalid", "archived", "session"])(
    "移除停止额确认时关联失效 %s，关闭仍需逐层确认", async reason => {
      const bridge = setup();
      await fromList();
      change("2");
      click("related");
      fireEvent.click(screen.getAllByRole("switch")[1]!);
      click("save");
      const submit = control("confirm");
      if (reason === "archived") bridge.archive();
      else if (reason === "session") bridge.replace([{ ...first, createdAt: 10 }, second]);
      else await bridge.change(reason === "moved" ? [moved] : reason === "deleted" ? [] :
        [{ ...original, ...(reason === "replaced" ? { createdAt: 2 } : { targetUnavailable: true }) }]);
      lost();
      fireEvent.click(submit);
      expect(screen.queryByTestId("budget-confirm")).toBeNull();
      click("cancel");
      click("discard");
      expect(input()).toHaveValue("2");
      lost();
      click("cancel");
      click("discard");
      expect(bridge.update).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])("试运行会话独立入口核对身份，宿主发现关联失效后禁止覆盖；临时=%s", async temporary => {
    const bridge = setup(temporary ? { ...original, targetSessionId: undefined } : original);
    bridge.update.mockResolvedValueOnce({ ok: false, reason: "association" });
    await fromTrial(temporary, "session");
    change("3");
    click("save");
    await waitFor(() => expect(control("cancel")).toHaveFocus());
    expect(bridge.update).toHaveBeenCalledExactlyOnceWith({
      target: { kind: "session", id: first.id }, expectedRevision: 4,
      expectedAutomation: { ...(temporary ? identity : expected), session }, policy: { warnAt: null, stopAt: 3 },
    });
    lost();
    expect(screen.queryByTestId("budget-compare")).toBeNull();
    expect(screen.queryByTestId("budget-save")).toBeNull();
    expect(input()).toHaveValue("3");
    click("cancel");
    click("discard");
    await waitFor(() => expect(button("Run once")).toBeEnabled());
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
  });

  it.each([true, false])("试运行的关联预算不可跨会话移除又重现；临时=%s", async temporary => {
    const bridge = setup(temporary ? { ...original, targetSessionId: undefined } : original);
    await fromTrial(temporary, "automation");
    click("related");
    change("3");
    bridge.replace([]);
    bridge.replace([first, second]);
    lost();
    expect(input()).toHaveValue("3");
    expect(input()).toBeDisabled();
    expect(bridge.update).not.toHaveBeenCalled();
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
  });

  it("重查期间冻结提交，身份未改的运行进度更新保留编辑与关联", async () => {
    const bridge = setup();
    await fromList();
    let resolve!: (rows: AutomationDefinition[]) => void;
    bridge.listAutomations.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    change("2");
    bridge.refresh();
    expect(control("save")).toBeDisabled();
    expect(control("related")).toBeDisabled();
    await act(async () => resolve([{ ...original, runCount: 3 }]));
    expect(input()).toHaveValue("2");
    expect(control("save")).toBeEnabled();
    expect(control("related")).toBeEnabled();
    expect(bridge.update).not.toHaveBeenCalled();
  });

  it("失效的旧拦截来源不能将会话写入口带到新绑定", async () => {
    const bridge = setup(moved);
    await screen.findByRole("listitem");
    await bridge.notify({ target: { kind: "session", id: first.id }, event: "blocked", reason: "unknown",
      source: { kind: "automation", id: original.id, sessionId: first.id, started: false } });
    expect(screen.queryByRole("button", { name: "View" })).toBeNull();
    await fromList();
    expect(control("related")).toHaveTextContent("Project · -new · Same");
  });
});
