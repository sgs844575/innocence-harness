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

describe("单次运行自动化", () => {
  it("真实定时与空闲任务沿用原操作，不读取会话或增加运行说明", async () => {
    const bridge = setup([
      { ...legacy, candidate: { ...legacy.candidate, trigger: { kind: "schedule", expression: "09:00", everyMs: 1000 } } },
      { ...manual, candidate: { ...manual.candidate, trigger: { kind: "idle", expression: "idle", idleForMs: 60000 } } },
    ]);
    renderPage();
    expect(await screen.findAllByRole("switch")).toHaveLength(2);
    expect(screen.queryByText("Run now")).toBeNull();
    expect(screen.queryByText(/When a run starts/)).toBeNull();
    expect(bridge.listSessions).not.toHaveBeenCalled();
  });

  it("旧定时和空闲提示仅手动运行，普通手动任务没有旧任务说明，停用时选择和执行均禁用", async () => {
    const idle: AutomationDefinition = {
      ...legacy, name: "Idle", id: "idle", targetSessionId: undefined,
      candidate: { ...legacy.candidate, trigger: { kind: "idle", expression: "idle" } },
    };
    const bridge = setup([legacy, idle, { ...manual, enabled: false }]);
    renderPage("zh-CN");
    await screen.findByText("目标会话");
    expect(screen.getByText("运行开始后，任务消息会发到目标会话。")).toBeVisible();
    expect(screen.getAllByText("仅手动运行")).toHaveLength(2);
    expect(screen.getAllByText("旧任务缺少有效的触发间隔。")).toHaveLength(2);
    expect(button("立即运行 · Review")).toBeEnabled();
    expect(button("立即运行 · Idle")).toBeDisabled();
    expect(button("本次会话 · Check")).toBeDisabled();
    expect(button("立即运行 · Check")).toHaveAttribute("title", "启用任务后可运行。");
    expect(bridge.listSessions).toHaveBeenCalledTimes(1);
  });

  it("绑定目标不可用或辅助会话时不改选；同名项目下的重复标题有唯一标识", async () => {
    const bridge = setup([legacy, { ...manual, targetSessionId: auxiliary.id }], [chat, another, auxiliary]);
    renderPage();
    await screen.findByText("Target chat");
    expect(screen.getByText(/Guide · 10c8d/)).toBeVisible();
    expect(screen.getByText("The original chat is unavailable.")).toBeVisible();
    expect(button("Run now · Check")).toBeDisabled();
    bridge.notify([another]);
    expect(screen.getAllByText("The original chat is unavailable.")).toHaveLength(2);
    expect(screen.queryByText("Choose a chat")).toBeNull();
    fireEvent.click(button("Run now · Review"));
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
  });

  it("未绑定不预选，关闭弹层不执行，选择只用于本次并在结束时回焦选择器", async () => {
    const bridge = setup([manual], [chat, another, auxiliary]);
    renderPage();
    const picker = await screen.findByRole("button", { name: "For this run · Check" });
    const run = button("Run now · Check");
    expect(run).toBeDisabled();
    expect(picker).toHaveTextContent("Choose a chat");
    fireEvent.click(picker);
    const popup = within(await screen.findByRole("dialog"));
    expect(popup.getAllByRole("button")).toHaveLength(2);
    expect(popup.getByRole("button", { name: "Guide · 10c8d · Release checklist" })).toHaveAttribute("aria-pressed", "false");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(run).toBeDisabled();
    fireEvent.click(picker);
    const choice = await screen.findByRole("button", { name: "Guide · 20c8d · Release checklist" });
    expect(choice.title).toContain(another.workspaceRoot);
    expect(choice.title).toContain(another.id);
    fireEvent.click(choice);
    expect(picker.title).toContain(another.id);
    expect(run).toBeEnabled();
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
    run.focus();
    fireEvent.click(run);
    expect(await screen.findByText("This run has ended. Guide · 20c8d · Release checklist")).toBeVisible();
    expect(bridge.runAutomationOnce).toHaveBeenCalledWith({ id: manual.id, sessionId: another.id, updatedAt: manual.updatedAt });
    expect(run).toBeDisabled();
    expect(picker).toHaveTextContent("Choose a chat");
    expect(picker).toHaveFocus();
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
    fireEvent.click(button("本次会话 · Check"));
    fireEvent.click(await screen.findByRole("button", { name: /Guide · 0c8d/ }));
    expect(button("立即运行 · Check")).toBeEnabled();
    bridge.notify([auxiliary]);
    expect(screen.getByText("暂无可用会话，请先创建会话。")).toBeVisible();
    bridge.notify([chat]);
    expect(button("立即运行 · Check")).toBeDisabled();
    page.unmount();
    expect(bridge.unsubscribe).toHaveBeenCalledTimes(bridge.onSessionsChanged.mock.calls.length);
  });

  it("等待时离开再返回仍防重入，开关可用，取消回执不抢焦点", async () => {
    const bridge = setup();
    let finish!: (result: AutomationRunOnceResult) => void;
    bridge.runAutomationOnce.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    bridge.updateAutomation.mockResolvedValue({ ...legacy, updatedAt: 9, enabled: false });
    const page = renderPage();
    await screen.findByText("Target chat");
    fireEvent.click(button("Run now · Review"));
    page.unmount();
    renderPage();
    await screen.findByText("Target chat");
    const run = button("Run now · Review");
    expect(run).toHaveAttribute("aria-busy", "true");
    expect(run).toBeDisabled();
    expect(run).toHaveTextContent("Queued or running…");
    fireEvent.click(run);
    expect(bridge.runAutomationOnce).toHaveBeenCalledTimes(1);
    expect(bridge.runAutomationOnce).toHaveBeenCalledWith({ id: legacy.id, sessionId: chat.id, updatedAt: 8 });
    const toggle = screen.getByRole("switch");
    expect(toggle).toBeEnabled();
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    const remove = button("Delete Review");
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
    const picker = await screen.findByRole("button", { name: "For this run · Check" });
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("button", { name: /Guide · 0c8d/ }));
    fireEvent.click(button("Run now · Check"));
    expect(picker).toBeDisabled();
    expect(picker).toHaveTextContent("0c8d");
    fireEvent.click(button("Delete Check"));
    expect(await screen.findByText("No automations yet")).toBeVisible();
    await act(async () => finish({ status: "failed" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  it("宿主拒绝和失败回执只显示安全文案，重试后成功清除失败状态", async () => {
    const bridge = setup();
    bridge.runAutomationOnce.mockRejectedValueOnce(privateError).mockResolvedValueOnce({ status: "failed" });
    renderPage("zh-CN");
    await screen.findByText("目标会话");
    const run = button("立即运行 · Review");
    run.focus();
    fireEvent.click(run);
    expect(await screen.findByRole("alert")).toHaveTextContent("本次运行失败，请重试。");
    expect(document.body).not.toHaveTextContent(privateError.message);
    expect(run).toBeEnabled();
    expect(run).toHaveFocus();
    fireEvent.click(run);
    expect(await screen.findByRole("alert")).toHaveTextContent("本次运行失败，请重试。");
    fireEvent.click(run);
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
    await screen.findByText("Target chat");
    fireEvent.click(button("Run now · Review"));
    first.unmount();
    bridge.listAutomations.mockImplementationOnce(() => new Promise((resolve) => { list = resolve; }));
    renderPage();
    await act(async () => finish({ status: "completed", disabledAt: 9 }));
    await act(async () => list([legacy]));
    await screen.findByText("Target chat");
    expect(screen.getByRole("switch")).not.toBeChecked();
    expect(button("Run now · Review")).toBeDisabled();
    expect(screen.getByText("This run has ended.")).toBeVisible();
    expect(bridge.updateAutomation).not.toHaveBeenCalled();
    bridge.updateAutomation.mockResolvedValueOnce({ ...legacy, updatedAt: 10 });
    fireEvent.click(screen.getByRole("switch"));
    await waitFor(() => expect(button("Run now · Review")).toBeEnabled());
    fireEvent.click(button("Run now · Review"));
    expect(bridge.runAutomationOnce).toHaveBeenLastCalledWith({ id: legacy.id, sessionId: chat.id, updatedAt: 10 });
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
    await screen.findByText("Target chat");
    const toggle = screen.getByRole("switch");
    fireEvent.click(button("Run now · Review"));
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).not.toBeChecked());
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle).toBeChecked());
    await act(async () => finish({ status: "completed", disabledAt: 9 }));
    expect(screen.getByText("This run has ended.")).toBeVisible();
    expect(toggle).toBeChecked();
    expect(button("Run now · Review")).toBeEnabled();
  });
});
