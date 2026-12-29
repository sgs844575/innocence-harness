// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationApi, AutomationDefinition, AutomationRunOnceResult } from "../../../shared/automationIpc";
import type { Session } from "../../../shared/ipc";
import { createT } from "../lib/i18n";
import { AutomationView } from "./AutomationView";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const chat: Session = {
  id: "project-10c8d", title: "Release checklist", workspaceRoot: "D:/Guide", messageCount: 4, createdAt: 1, updatedAt: 4,
};
const another = { ...chat, id: "project-20c8d" };
const auxiliary = { ...chat, id: "aux", title: "Auxiliary", aux: true };
const legacy: AutomationDefinition = {
  id: "daily", name: "Review", enabled: true, targetSessionId: chat.id, createdAt: 1, updatedAt: 8,
  candidate: {
    trigger: { kind: "schedule", expression: "09:00" },
    actions: [{ kind: "review", command: "Review changes" }], constraints: [], reviewSummary: "Check builds",
  },
};
const manual: AutomationDefinition = {
  ...legacy, id: "manual", name: "Check", targetSessionId: undefined,
  candidate: { ...legacy.candidate, trigger: { kind: "manual", expression: "check" } },
};
const privateError = new Error("private runtime details");
const renderPage = (locale: "zh-CN" | "en-US" = "en-US") => render(<AutomationView t={createT(locale)} onBack={vi.fn()} />);
const button = (name: string) => screen.getByRole("button", { name });

function setup(items = [legacy], sessions = [chat]) {
  let notify!: (list: Session[]) => void;
  const unsubscribe = vi.fn();
  const bridge = {
    listAutomations: vi.fn<AutomationApi["listAutomations"]>().mockResolvedValue(items),
    updateAutomation: vi.fn<AutomationApi["updateAutomation"]>(),
    deleteAutomation: vi.fn<AutomationApi["deleteAutomation"]>().mockResolvedValue(true),
    listSessions: vi.fn<() => Promise<Session[]>>().mockResolvedValue(sessions),
    onSessionsChanged: vi.fn((listener: typeof notify) => { notify = listener; return unsubscribe; }),
    runAutomationOnce: vi.fn<AutomationApi["runAutomationOnce"]>().mockResolvedValue({ status: "completed" }),
  };
  vi.stubGlobal("innocencecode", bridge);
  return { ...bridge, notify: (list: Session[]) => act(() => notify(list)), unsubscribe };
}

function submit(name = "Review", zh = false) {
  fireEvent.click(button((zh ? "试运行 · " : "Test run · ") + name));
  fireEvent.click(button(zh ? "确认运行一次" : "Run once"));
}

describe("单次运行自动化", () => {
  it.each(["schedule", "idle"] as const)("已绑定的 %s 任务可确认试运行，共用会话清单，不改变触发配置", async (kind) => {
    const trigger = kind === "schedule" ? { kind, expression: "09:00", everyMs: 1000 } as const
      : { kind, expression: "idle", idleForMs: 60000 } as const;
    const bridge = setup([{ ...legacy, candidate: { ...legacy.candidate, trigger } }]);
    renderPage();
    expect(await screen.findAllByRole("switch")).toHaveLength(1);
    expect(screen.queryByText(/When a run starts/)).toBeNull();
    expect(bridge.listSessions).toHaveBeenCalledOnce();
    const run = button("Test run · Review");
    run.focus();
    fireEvent.click(run);
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Start a test run?");
    expect(button("Cancel")).toHaveFocus();
    expect(screen.getByRole("dialog")).toHaveTextContent("D:/Guide");
    expect(screen.getByRole("dialog")).toHaveTextContent("incur charges");
    expect(screen.getByRole("dialog")).toHaveTextContent("Cancellation while queued does not count.");
    fireEvent.click(screen.getByText("Preview"));
    expect(screen.getByText("Review changes")).toBeVisible();
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(run).toHaveFocus());
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
    submit();
    expect(bridge.runAutomationOnce).toHaveBeenCalledExactlyOnceWith({
      id: legacy.id, sessionId: chat.id, updatedAt: 8, testRun: true,
    });
    expect(bridge.updateAutomation).not.toHaveBeenCalled();
    await screen.findByText("This run has ended.");
  });

  it("旧定时和空闲提示仅手动运行，普通手动任务没有旧任务说明，停用时不能选择或执行", async () => {
    const idle: AutomationDefinition = {
      ...legacy, name: "Idle", id: "idle", targetSessionId: undefined,
      candidate: { ...legacy.candidate, trigger: { kind: "idle", expression: "idle" } },
    };
    const bridge = setup([legacy, idle, { ...manual, enabled: false }]);
    renderPage("zh-CN");
    await screen.findByText("Guide · Release checklist");
    expect(screen.getAllByText("仅可手动运行")).toHaveLength(2);
    expect(screen.getAllByText(/原表达式没有有效间隔/)).toHaveLength(2);
    expect(button("试运行 · Review")).toBeEnabled();
    fireEvent.click(button("试运行 · Check"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(button("试运行 · Check")).toHaveAttribute("title", "启用任务后可试运行。");
    fireEvent.click(button("试运行 · Idle"));
    expect(button("确认运行一次")).toBeDisabled();
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
    expect(bridge.listSessions).toHaveBeenCalledTimes(1);
  });

  it("绑定目标不可用或辅助会话时不改选；同名项目下的重复标题有唯一标识", async () => {
    const bridge = setup([legacy, { ...manual, targetSessionId: auxiliary.id }], [chat, another, auxiliary]);
    renderPage();
    expect(await screen.findByText(/Guide · 10c8d/)).toBeVisible();
    expect(screen.getByText("Choose another target first")).toBeVisible();
    expect(button("Test run · Check")).toBeDisabled();
    bridge.notify([another]);
    expect(screen.getAllByText("Choose another target first")).toHaveLength(2);
    expect(screen.queryByText("Choose a chat")).toBeNull();
    fireEvent.click(button("Test run · Review"));
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
  });

  it("未绑定不预选，关闭弹层不执行，选择只用于本次并在结束时回焦", async () => {
    const bridge = setup([manual], [chat, another, auxiliary]);
    renderPage();
    const run = await screen.findByRole("button", { name: "Test run · Check" });
    run.focus();
    fireEvent.click(run);
    const picker = button("Chat for this run · Check");
    expect(picker).toHaveFocus();
    expect(button("Run once")).toBeDisabled();
    expect(picker).toHaveTextContent("Choose a chat");
    fireEvent.click(picker);
    const first = await screen.findByRole("button", { name: "Guide · 10c8d · Release checklist" });
    const popup = within(first.closest('[role="dialog"]') as HTMLElement);
    expect(popup.getAllByRole("button")).toHaveLength(2);
    expect(first).toHaveAttribute("aria-pressed", "false");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.getAllByRole("dialog")).toHaveLength(1));
    expect(button("Run once")).toBeDisabled();
    fireEvent.click(picker);
    const choice = await screen.findByRole("button", { name: "Guide · 20c8d · Release checklist" });
    expect(choice.title).toContain(another.workspaceRoot);
    expect(choice.title).toContain(another.id);
    fireEvent.click(choice);
    expect(picker.title).toContain(another.id);
    expect(button("Run once")).toBeEnabled();
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
    fireEvent.click(button("Run once"));
    expect(await screen.findByText("This run has ended. Guide · 20c8d · Release checklist")).toBeVisible();
    expect(bridge.runAutomationOnce).toHaveBeenCalledWith({
      id: manual.id, sessionId: another.id, updatedAt: manual.updatedAt, testRun: true,
    });
    await waitFor(() => expect(run).toHaveFocus());
    fireEvent.click(run);
    expect(button("Chat for this run · Check")).toHaveTextContent("Choose a chat");
    expect(button("Run once")).toBeDisabled();
    expect(bridge.updateAutomation).not.toHaveBeenCalled();
  });

  it("会话列表失败可重试，广播比迟到的请求新，重现已移除的会话不恢复旧选择", async () => {
    const bridge = setup([manual]);
    let finish!: (list: Session[]) => void;
    bridge.listSessions.mockRejectedValueOnce(privateError).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const page = renderPage("zh-CN");
    expect(await screen.findByRole("alert")).toHaveTextContent("未能读取会话列表。");
    expect(document.body).not.toHaveTextContent(privateError.message);
    fireEvent.click(button("重试"));
    expect(screen.getByRole("status")).toHaveTextContent("正在读取会话…");
    bridge.notify([chat]);
    await act(async () => finish([]));
    fireEvent.click(button("试运行 · Check"));
    fireEvent.click(button("本次会话 · Check"));
    fireEvent.click(await screen.findByRole("button", { name: /Guide · 0c8d/ }));
    expect(button("确认运行一次")).toBeEnabled();
    bridge.notify([auxiliary]);
    expect(within(screen.getByRole("dialog")).getByText("暂无可用会话，请先创建会话。")).toBeVisible();
    bridge.notify([chat]);
    expect(button("确认运行一次")).toBeDisabled();
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
    page.unmount();
    expect(bridge.unsubscribe).toHaveBeenCalledTimes(bridge.onSessionsChanged.mock.calls.length);
  });

  it("等待时离开再返回仍防重入，开关可用，取消回执不抢焦点", async () => {
    const bridge = setup();
    let finish!: (result: AutomationRunOnceResult) => void;
    bridge.runAutomationOnce.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    bridge.updateAutomation.mockResolvedValue({ ...legacy, updatedAt: 9, enabled: false });
    const page = renderPage();
    await screen.findByText("Guide · Release checklist");
    submit();
    page.unmount();
    renderPage();
    await screen.findByText("Guide · Release checklist");
    const run = button("Test run · Review");
    expect(run).toHaveAttribute("aria-busy", "true");
    expect(run).toBeDisabled();
    expect(run).toHaveAttribute("title", "This automation is already queued or running.");
    fireEvent.click(run);
    expect(bridge.runAutomationOnce).toHaveBeenCalledTimes(1);
    expect(bridge.runAutomationOnce).toHaveBeenCalledWith({ id: legacy.id, sessionId: chat.id, updatedAt: 8, testRun: true });
    const toggle = screen.getByRole("switch");
    expect(toggle).toBeEnabled();
    fireEvent.click(toggle);
    expect(button("Cancel")).toHaveFocus();
    expect(bridge.updateAutomation).not.toHaveBeenCalled();
    fireEvent.click(button("Disable"));
    await waitFor(() => expect(toggle).not.toBeChecked());
    const remove = button("Delete · Review");
    remove.focus();
    await act(async () => finish({ status: "cancelled" }));
    expect(screen.getByText("This run has stopped.")).toBeVisible();
    expect(remove).toHaveFocus();
    expect(run).toBeDisabled();
  });

  it("临时目标执行中，禁用选择器，删除任务后迟到的回执不会重新出现", async () => {
    const bridge = setup([manual]);
    let finish!: (result: AutomationRunOnceResult) => void;
    bridge.runAutomationOnce.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Test run · Check" }));
    const picker = button("Chat for this run · Check");
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("button", { name: /Guide · 0c8d/ }));
    fireEvent.click(button("Run once"));
    expect(button("Test run · Check")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Chat for this run · Check" })).toBeNull();
    expect(screen.getByText(/Guide · 0c8d/)).toBeVisible();
    fireEvent.click(button("Delete · Check"));
    expect(screen.getByRole("dialog")).toHaveTextContent("Started runs still count.");
    fireEvent.click(button("Delete"));
    expect(await screen.findByText("No automations yet")).toBeVisible();
    await act(async () => finish({ status: "failed" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  it("宿主拒绝和失败回执只显示安全文案，重试后成功清除失败状态", async () => {
    const bridge = setup();
    bridge.runAutomationOnce.mockRejectedValueOnce(privateError).mockResolvedValueOnce({ status: "failed" });
    renderPage("zh-CN");
    await screen.findByText("Guide · Release checklist");
    const run = button("试运行 · Review");
    run.focus();
    submit("Review", true);
    expect(await screen.findByRole("alert")).toHaveTextContent("未收到试运行回执，请先核对运行历史。");
    expect(screen.getByRole("alert")).not.toHaveTextContent("请重试");
    expect(document.body).not.toHaveTextContent(privateError.message);
    expect(run).toBeEnabled();
    await waitFor(() => expect(run).toHaveFocus());
    submit("Review", true);
    expect(await screen.findByRole("alert")).toHaveTextContent("本次运行失败，请重试。");
    submit("Review", true);
    expect(await screen.findByText("本次运行已结束。")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(bridge.runAutomationOnce).toHaveBeenCalledTimes(3);
  });

  it("进入页面时列表仍在读取，循环任务完成并停用的回执也可更新旧列表", async () => {
    const bridge = setup();
    let finish!: (result: AutomationRunOnceResult) => void;
    let list!: (items: AutomationDefinition[]) => void;
    bridge.runAutomationOnce.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const first = renderPage();
    await screen.findByText("Guide · Release checklist");
    submit();
    first.unmount();
    bridge.listAutomations.mockImplementationOnce(() => new Promise((resolve) => { list = resolve; }));
    renderPage();
    await act(async () => finish({ status: "completed", disabledAt: 9 }));
    await act(async () => list([legacy]));
    await screen.findByText("Guide · Release checklist");
    expect(screen.getByRole("switch")).not.toBeChecked();
    expect(button("Test run · Review")).toBeDisabled();
    expect(screen.getByText("This run has ended.")).toBeVisible();
    expect(bridge.updateAutomation).not.toHaveBeenCalled();
    bridge.updateAutomation.mockResolvedValueOnce({ ...legacy, updatedAt: 10 });
    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(button("Test run · Review")).toBeEnabled());
    submit();
    expect(bridge.runAutomationOnce).toHaveBeenLastCalledWith({ id: legacy.id, sessionId: chat.id, updatedAt: 10, testRun: true });
    expect(await screen.findByText("This run has ended.")).toBeVisible();
  });

  it("迟到的自动停用回执不能覆盖更新的开关状态", async () => {
    const bridge = setup();
    let finish!: (result: AutomationRunOnceResult) => void;
    bridge.runAutomationOnce.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    bridge.updateAutomation
      .mockResolvedValueOnce({ ...legacy, enabled: false, updatedAt: 10 })
      .mockResolvedValueOnce({ ...legacy, enabled: true, updatedAt: 11 });
    renderPage();
    await screen.findByText("Guide · Release checklist");
    const toggle = screen.getByRole("switch");
    submit();
    fireEvent.click(toggle);
    fireEvent.click(button("Disable"));
    await waitFor(() => expect(toggle).not.toBeChecked());
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    await act(async () => finish({ status: "completed", disabledAt: 9 }));
    expect(screen.getByText("This run has ended.")).toBeVisible();
    expect(toggle).toBeChecked();
    expect(button("Test run · Review")).toBeEnabled();
  });
});
