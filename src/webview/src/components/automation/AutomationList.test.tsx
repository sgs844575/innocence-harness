// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationApi, AutomationDefinition, AutomationRunView } from "../../../../shared/automationIpc";
import type { Session } from "../../../../shared/ipc";
import { createT } from "../../lib/i18n";
import { AutomationView } from "../AutomationView";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const chat: Session = {
  id: "chat", title: "Notes", workspaceRoot: "D:/Work", messageCount: 1, createdAt: 1, updatedAt: 1,
};
const check: AutomationDefinition = {
  id: "check", name: "Check", targetSessionId: chat.id, enabled: true, createdAt: 1, updatedAt: 2,
  runCount: 1, maxRuns: 4,
  candidate: {
    trigger: { kind: "idle", idleForMs: 180_000, expression: "Idle" },
    actions: [{ kind: "review", command: "Review changes." }], constraints: [], reviewSummary: "Daily review",
  },
};
const other = { ...check, id: "other", name: "Other", enabled: false,
  candidate: { ...check.candidate, reviewSummary: "Archive" } };
const run: AutomationRunView = {
  id: "A", sessionId: chat.id, trigger: "idle", status: "running", reservedAt: 5, startedAt: 6,
};
const running = { ...check, latestRun: run };
const next = { ...check, latestRun: { ...run, id: "B", status: "reserved" as const, reservedAt: 10, startedAt: undefined } };
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const mount = (initialHistoryId?: string) =>
  render(<AutomationView t={createT("en-US")} onBack={vi.fn()} initialHistoryId={initialHistoryId} />);

function setup(items: AutomationDefinition[] = [check]) {
  const dispose = vi.fn();
  const offSessions = vi.fn();
  const offSidebar = vi.fn();
  type Sidebar = { archived: Record<string, boolean> };
  let sidebar!: (state: Sidebar) => void;
  let sessions!: (rows: Session[]) => void;
  let changed!: (id: string) => void;
  const main = {
    listAutomations: vi.fn<AutomationApi["listAutomations"]>().mockResolvedValue(items),
    onAutomationsChanged: vi.fn<AutomationApi["onAutomationsChanged"]>((cb) => { changed = cb; return dispose; }),
    listSessions: vi.fn().mockResolvedValue([chat]),
    getSidebarState: vi.fn<() => Promise<Sidebar>>().mockResolvedValue({ archived: {} }),
    onSessionsChanged: vi.fn((cb: typeof sessions) => { sessions = cb; return offSessions; }),
    onSidebarChanged: vi.fn((cb: typeof sidebar) => { sidebar = cb; return offSidebar; }),
    runAutomationOnce: vi.fn<AutomationApi["runAutomationOnce"]>().mockResolvedValue({ status: "completed" }),
    updateAutomation: vi.fn<AutomationApi["updateAutomation"]>(),
    saveAutomation: vi.fn<AutomationApi["saveAutomation"]>(),
    deleteAutomation: vi.fn<AutomationApi["deleteAutomation"]>().mockResolvedValue(true),
    automationHistory: vi.fn<AutomationApi["automationHistory"]>().mockResolvedValue([]),
  };
  vi.stubGlobal("innocencecode", main);
  return {
    ...main, dispose, offSessions, offSidebar,
    notify: (id = check.id) => act(async () => changed(id)),
    chats: (rows: Session[]) => act(() => sessions(rows)),
    archive: (value: boolean) => act(() => sidebar({ archived: { [chat.id]: value } })),
  };
}

describe("自动化列表版本和目标边界", () => {
  it.each(["delete", "disable"])("旧确认不能 %s 接替的任务，即使定义版本相同", async (operation) => {
    const bridge = setup([running]);
    mount();
    await screen.findByText("Running");
    const deleting = operation === "delete";
    const open = () => fireEvent.click(deleting ? button("Delete · Check") : screen.getByRole("switch"));
    const confirm = () => button(deleting ? "Delete" : "Disable");
    open();
    expect(button("Cancel")).toHaveFocus();
    expect(confirm()).toBeEnabled();
    bridge.listAutomations.mockResolvedValue([next]);
    await bridge.notify();
    expect(screen.getByRole("alert")).toHaveTextContent("This automation changed");
    expect(confirm()).toBeDisabled();
    fireEvent.click(confirm());
    expect(bridge.deleteAutomation).not.toHaveBeenCalled();
    expect(bridge.updateAutomation).not.toHaveBeenCalled();
    fireEvent.click(button("Cancel"));
    open();
    bridge.updateAutomation.mockResolvedValue({ ...next, enabled: false, updatedAt: 3 });
    fireEvent.click(confirm());
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    if (deleting) expect(bridge.deleteAutomation).toHaveBeenCalledExactlyOnceWith(check.id, 2, "B");
    else expect(bridge.updateAutomation).toHaveBeenCalledExactlyOnceWith({
      op: "setEnabled", id: check.id, expectedUpdatedAt: 2, expectedActiveRunId: "B", enabled: false,
    });
  });

  it("宿主发现等待时运行已结束，拒绝后刷新并要求重新核对", async () => {
    const bridge = setup([running]);
    mount();
    fireEvent.click(await screen.findByRole("switch"));
    bridge.updateAutomation.mockRejectedValue(new Error("secret"));
    bridge.listAutomations.mockResolvedValue([{ ...check, latestRun: { ...run, status: "completed", endedAt: 9 } }]);
    fireEvent.click(button("Disable"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("This automation changed"));
    expect(button("Disable")).toBeDisabled();
    expect(document.body).not.toHaveTextContent("secret");
    fireEvent.click(button("Cancel"));
    expect(screen.getByText("Completed")).toBeVisible();
    expect(screen.getByRole("switch")).toBeChecked();
  });

  it("启停回执在终态重读期间先落地时，仍显示同一新版本的真实终态", async () => {
    const bridge = setup([running]);
    let saved!: (value: AutomationDefinition) => void;
    let listed!: (value: AutomationDefinition[]) => void;
    bridge.updateAutomation.mockImplementationOnce(() => new Promise((resolve) => { saved = resolve; }));
    mount();
    fireEvent.click(await screen.findByRole("switch"));
    fireEvent.click(button("Disable"));
    bridge.listAutomations.mockImplementationOnce(() => new Promise((resolve) => { listed = resolve; }));
    await bridge.notify();
    const updated = { ...running, updatedAt: 3, enabled: false };
    await act(async () => saved(updated));
    expect(screen.getByText("Running")).toBeVisible();
    await act(async () => listed([{ ...updated, latestRun: { ...run, status: "cancelled", endedAt: 9 } }]));
    expect(screen.getByText("Cancelled")).toBeVisible();
    expect(screen.getByRole("switch")).not.toBeChecked();
    expect(button("Test run · Check")).toHaveAttribute("aria-busy", "false");
  });

  it("试运行等待变更重读，忽略早先的响应，禁止已经过时的确认", async () => {
    const bridge = setup();
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Test run · Check" }));
    let finish!: (rows: AutomationDefinition[]) => void;
    bridge.listAutomations.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await bridge.notify();
    expect(button("Run once")).toBeDisabled();
    bridge.listAutomations.mockResolvedValue([{ ...check, name: "Now", updatedAt: 3 }]);
    await bridge.notify(other.id);
    await act(async () => finish([check]));
    expect(button("Run once")).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("This automation changed");
    fireEvent.click(button("Cancel"));
    fireEvent.click(button("Test run · Now"));
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
    const submit = button("Run once");
    fireEvent.click(submit);
    fireEvent.click(submit);
    expect(bridge.runAutomationOnce).toHaveBeenCalledExactlyOnceWith({
      id: check.id, sessionId: chat.id, updatedAt: 3, testRun: true,
    });
    await screen.findByText("This run has ended.");
  });

  it("确认时被归档、移除重建或改换工作区的会话必须重新核对", async () => {
    const bridge = setup();
    let finish!: (value: { archived: Record<string, boolean> }) => void;
    bridge.getSidebarState.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const page = mount();
    await screen.findByRole("switch");
    expect(button("Test run · Check")).toBeDisabled();
    bridge.archive(false);
    await act(async () => finish({ archived: { [chat.id]: true } }));
    for (const change of [
      () => { bridge.archive(true); bridge.archive(false); },
      () => { bridge.chats([]); bridge.chats([chat]); },
      () => bridge.chats([{ ...chat, workspaceRoot: "D:/Moved" }]),
    ]) {
      fireEvent.click(button("Test run · Check"));
      expect(button("Run once")).toBeEnabled();
      change();
      expect(button("Run once")).toBeDisabled();
      fireEvent.click(button("Cancel"));
    }
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
    page.unmount();
    for (const unsubscribe of [bridge.dispose, bridge.offSessions, bridge.offSidebar]) expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("迟到的写回不能覆盖新版本，删除后不能复活", async () => {
    const bridge = setup([check, other]);
    let confirm!: (item: AutomationDefinition) => void;
    bridge.updateAutomation.mockImplementationOnce(() => new Promise((resolve) => { confirm = resolve; }));
    mount();
    fireEvent.click(await screen.findByRole("switch", { name: "Disable · Check" }));
    bridge.listAutomations.mockResolvedValue([{ ...check, updatedAt: 6, name: "Newest" }, other]);
    await bridge.notify();
    await act(async () => confirm({ ...check, updatedAt: 5, enabled: false }));
    expect(screen.getByRole("switch", { name: "Disable · Newest" })).toBeChecked();
    expect(screen.queryByText("Automation disabled")).toBeNull();
    bridge.updateAutomation.mockImplementationOnce(() => new Promise((resolve) => { confirm = resolve; }));
    fireEvent.click(screen.getByRole("switch", { name: "Disable · Newest" }));
    bridge.listAutomations.mockResolvedValue([other]);
    await bridge.notify();
    await act(async () => confirm({ ...check, updatedAt: 7, enabled: false }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByRole("switch", { name: "Enable · Other" })).not.toBeChecked();
  });

  it("临时目标可按页面标签搜索，试运行核对单次用量和循环设置", async () => {
    const temporary = { ...check, targetSessionId: undefined, maxRuns: undefined,
      candidate: { ...check.candidate, trigger: { kind: "manual" as const, expression: "Once" } } };
    const loop = { ...other, enabled: true, loop: { loopFile: "notes.md", pacing: { minMs: 60_000, maxMs: 120_000 } } };
    const bridge = setup([temporary, loop]);
    mount();
    const search = await screen.findByRole("searchbox");
    fireEvent.change(search, { target: { value: "Choose at run time" } });
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("1 run")).toBeVisible();
    fireEvent.change(search, { target: { value: "Other" } });
    fireEvent.click(button("Test run · Other"));
    fireEvent.click(screen.getByText("Preview"));
    expect(screen.getByText("notes.md")).toBeVisible();
    expect(screen.getByText("1 minute – 2 minutes")).toBeVisible();
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
  });

  it("试运行回执迟到时，已经收到的新运行记录仍为准", async () => {
    const bridge = setup();
    let lost!: (error: Error) => void;
    bridge.runAutomationOnce.mockImplementationOnce(() => new Promise((_resolve, reject) => { lost = reject; }));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Test run · Check" }));
    fireEvent.click(button("Run once"));
    const pending = screen.queryByText("Queued or running…");
    bridge.listAutomations.mockResolvedValue([{ ...check, runCount: 2,
      latestRun: { ...run, status: "completed", endedAt: 9 } }]);
    await bridge.notify();
    await act(async () => lost(new Error("private")));
    expect(pending).not.toBeNull();
    expect(screen.getByText("Completed")).toBeVisible();
    expect(screen.getByText("2 / 4 runs")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("失败仅属于当时的版本和运行，不能跟随编辑或新的运行", async () => {
    const prior = { ...check, latestRun: { ...run, status: "completed" as const, endedAt: 10 } };
    const bridge = setup([prior]);
    bridge.runAutomationOnce.mockResolvedValue({ status: "failed" });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Test run · Check" }));
    fireEvent.click(button("Run once"));
    expect(await screen.findByRole("alert")).toHaveTextContent("This run failed.");
    bridge.listAutomations.mockResolvedValue([{ ...prior, updatedAt: 3, name: "Updated" }]);
    await bridge.notify();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(button("Test run · Updated"));
    fireEvent.click(button("Run once"));
    expect(await screen.findByRole("alert")).toHaveTextContent("This run failed.");
    bridge.listAutomations.mockResolvedValue([{ ...prior, updatedAt: 3, name: "Updated", runCount: 2,
      latestRun: { ...prior.latestRun, id: "B", reservedAt: 11, startedAt: 12, endedAt: 13 } }]);
    await bridge.notify();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("Completed")).toBeVisible();
  });

  it("没有历史的旧会话回执不能出现在改绑的新会话下", async () => {
    const bridge = setup();
    const nextChat = { ...chat, id: "next", title: "Changed chat" };
    bridge.listSessions.mockResolvedValue([chat, nextChat]);
    let finish!: () => void;
    bridge.runAutomationOnce.mockImplementation(() => new Promise((resolve) => {
      finish = () => resolve({ status: "completed" });
    }));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Test run · Check" }));
    fireEvent.click(button("Run once"));
    bridge.listAutomations.mockResolvedValue([{ ...check, updatedAt: 3, targetSessionId: nextChat.id }]);
    await bridge.notify();
    await act(async () => finish());
    expect(screen.queryByText("This run has ended.")).toBeNull();
    expect(screen.getByText("Work · Changed chat")).toBeVisible();
  });
});

describe("自动化页面流转", () => {
  it("长会话的未确认反馈在历史区之外可独立聚焦和滚动", async () => {
    const manual = { ...check, targetSessionId: undefined, candidate: { ...check.candidate,
      trigger: { kind: "manual" as const, expression: "Once" } } };
    const bridge = setup([manual]);
    bridge.listSessions.mockResolvedValue([{ ...chat, title: "long ".repeat(250) }]);
    bridge.runAutomationOnce.mockRejectedValue(new Error("private"));
    mount(manual.id);
    await screen.findByText("No runs recorded yet");
    fireEvent.click(button("Test run"));
    fireEvent.click(button("Chat for this run · Check"));
    fireEvent.click(await screen.findByRole("button", { name: /Work · chat · long/ }));
    fireEvent.click(button("Run once"));
    const error = await screen.findByRole("alert");
    expect(error).toHaveTextContent("Check run history first.");
    const feedback = error.parentElement!;
    expect(feedback.previousElementSibling).toContainElement(button("Back to automations"));
    expect(feedback).toHaveAttribute("tabindex", "0");
    feedback.focus();
    expect(feedback).toHaveFocus();
  });

  it("筛选和搜索按名称、摘要及会话工作，历史共用试运行和编辑入口，返回时保留条件与焦点", async () => {
    const bridge = setup([check, other]);
    mount();
    const search = await screen.findByRole("searchbox");
    fireEvent.change(search, { target: { value: "notes" } });
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    fireEvent.click(button(/Disabled/));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    fireEvent.change(search, { target: { value: "DAILY" } });
    expect(screen.getByText("No matching automations")).toBeVisible();
    fireEvent.click(button("Clear filters"));
    expect(search).toHaveValue("");
    fireEvent.change(search, { target: { value: "DAILY" } });
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    fireEvent.click(button("Run history · Check"));
    await screen.findByText("No runs recorded yet");
    fireEvent.click(button("Test run"));
    expect(screen.getByRole("dialog")).toHaveTextContent(chat.workspaceRoot!);
    fireEvent.click(button("Cancel"));
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
    fireEvent.click(button("Edit"));
    expect(screen.getByDisplayValue("Check")).toBeVisible();
    fireEvent.click(button("Cancel"));
    await screen.findByText("No runs recorded yet");
    fireEvent.click(button("Back to automations"));
    expect(screen.getByRole("searchbox")).toHaveValue("DAILY");
    expect(button("Run history · Check")).toHaveFocus();
    fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Escape" });
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(bridge.onAutomationsChanged).toHaveBeenCalledOnce();
    expect(bridge.listSessions).toHaveBeenCalledOnce();
  });

  it("历史仅在对应定义事件重读，列表失败保留重试，删除后退回列表", async () => {
    const bridge = setup([check, other]);
    mount(check.id);
    await screen.findByText("No runs recorded yet");
    await bridge.notify(other.id);
    expect(bridge.automationHistory).toHaveBeenCalledTimes(1);
    await bridge.notify();
    expect(bridge.automationHistory).toHaveBeenCalledTimes(2);
    bridge.listAutomations.mockRejectedValueOnce(new Error("secret"));
    await bridge.notify();
    expect(screen.getByRole("alert")).not.toHaveTextContent("secret");
    expect(button("Test run")).toBeDisabled();
    button("Retry").focus();
    fireEvent.click(button("Retry"));
    await waitFor(() => expect(button("Test run")).toBeEnabled());
    expect(button("Back to automations")).toHaveFocus();
    bridge.listAutomations.mockResolvedValue([other]);
    await bridge.notify();
    expect(screen.getByText("This automation is no longer available.")).toBeVisible();
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(button("New automation")).toHaveFocus();
  });
});

it.each(["save", "broadcast", "late"])("启停失败提示只属于提交时的定义版本，%s 更新后失效", async (mode) => {
  const bridge = setup();
  const updated = { ...check, enabled: false, updatedAt: 7 };
  bridge.saveAutomation.mockResolvedValue({ ok: true, definition: updated });
  let fail!: () => void;
  bridge.updateAutomation.mockImplementationOnce(() => new Promise((_resolve, reject) => {
    fail = () => reject(new Error("removed"));
  }));
  mount();
  fireEvent.click(await screen.findByRole("switch", { name: "Disable · Check" }));
  if (mode === "late") {
    bridge.listAutomations.mockResolvedValue([updated]);
    await bridge.notify();
    expect(screen.getByRole("switch", { name: "Enable · Check" })).toBeDisabled();
  }
  await act(async () => fail());
  if (mode !== "late") expect(await screen.findByRole("alert")).toHaveTextContent("Could not update");
  if (mode === "broadcast") {
    bridge.listAutomations.mockResolvedValue([updated]);
    await bridge.notify();
  } else if (mode === "save") {
    fireEvent.click(button("Edit · Check"));
    fireEvent.click(screen.getByRole("switch", { name: "Enable automation" }));
    fireEvent.click(button("Save"));
    expect(await screen.findByText("Automation saved")).toBeVisible();
  }
  expect(screen.getByRole("switch", { name: "Enable · Check" })).toBeEnabled();
  expect(screen.queryByRole("alert")).toBeNull();
});
