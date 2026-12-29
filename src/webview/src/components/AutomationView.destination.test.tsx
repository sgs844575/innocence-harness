// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationApi, AutomationDefinition, AutomationTargetPreview } from "../../../shared/automationIpc";
import type { Session } from "../../../shared/ipc";
import { createT } from "../lib/i18n";
import { AutomationView } from "./AutomationView";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const home: Session = {
  id: "chat-one", title: "First", workspaceRoot: "D:/Cached", createdAt: 1, updatedAt: 11, messageCount: 0,
};
const another = { ...home, id: "chat-two", title: "Second", createdAt: 2 };
const definition: AutomationDefinition = {
  id: "d", name: "Check", enabled: true, updatedAt: 12, createdAt: 4,
  candidate: {
    trigger: { kind: "manual", expression: "Once" },
    actions: [{ kind: "review", command: "Review changes." }], constraints: [], reviewSummary: "Check files",
  },
};
const preview: AutomationTargetPreview = {
  sessionId: home.id, createdAt: home.createdAt, workspaceRoot: "D:/Real workspace",
  taskId: "task-a", routeId: "branch-b", workspaceId: "opaque-id",
};
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const dialog = () => within(screen.getByRole("dialog"));

function setup(bound = true) {
  let publish!: (rows: Session[]) => void;
  const bridge = {
    listAutomations: vi.fn().mockResolvedValue([{ ...definition, targetSessionId: bound ? home.id : undefined }]),
    listSessions: vi.fn().mockResolvedValue([home, another]),
    onSessionsChanged: vi.fn((cb: typeof publish) => { publish = cb; return vi.fn(); }),
    getAutomationTarget: vi.fn<AutomationApi["getAutomationTarget"]>().mockResolvedValue(preview),
    runAutomationOnce: vi.fn<AutomationApi["runAutomationOnce"]>().mockResolvedValue({ status: "completed" }),
  };
  vi.stubGlobal("innocencecode", bridge);
  render(<AutomationView t={createT("en-US")} onBack={vi.fn()} />);
  return { ...bridge, chats: (rows: Session[]) => act(() => publish(rows)) };
}

describe("试运行前核对真实目标", () => {
  it("仅打开试运行时读取，显示实际任务工作区与路由并携带完整身份", async () => {
    const bridge = setup();
    let checked!: (value: AutomationTargetPreview) => void;
    bridge.getAutomationTarget.mockImplementationOnce(() => new Promise((resolve) => { checked = resolve; }));
    const open = await screen.findByRole("button", { name: "Test run · Check" });
    expect(bridge.getAutomationTarget).not.toHaveBeenCalled();
    fireEvent.click(open);
    expect(bridge.getAutomationTarget).toHaveBeenCalledExactlyOnceWith(home.id);
    expect(dialog().getByRole("status")).toBeVisible();
    expect(button("Run once")).toBeDisabled();
    fireEvent.click(button("Run once"));
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
    await act(async () => checked(preview));
    const modal = screen.getByRole("dialog");
    expect(modal).toHaveTextContent(preview.workspaceRoot);
    expect(modal).toHaveTextContent(preview.taskId);
    expect(modal).toHaveTextContent(preview.routeId);
    expect(modal).not.toHaveTextContent(preview.workspaceId);
    expect(modal).not.toHaveTextContent(home.workspaceRoot!);
    expect(button("Cancel")).toHaveFocus();
    fireEvent.click(button("Run once"));
    expect(bridge.runAutomationOnce).toHaveBeenCalledExactlyOnceWith({
      id: definition.id, updatedAt: definition.updatedAt, sessionId: home.id, testRun: true, expectedTarget: preview,
    });
    await screen.findByText("This run has ended.");
  });

  it.each(["rejected", "stale", "wrong-session"])("核对失败时阻止执行并支持重试 · %s", async (error) => {
    const bridge = setup();
    if (error === "rejected") bridge.getAutomationTarget.mockRejectedValueOnce(new Error("private details"));
    else bridge.getAutomationTarget.mockResolvedValueOnce({
      ...preview, ...(error === "stale" ? { createdAt: 99 } : { sessionId: another.id }),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Test run · Check" }));
    expect(await dialog().findByRole("alert")).not.toHaveTextContent("private details");
    expect(button("Run once")).toBeDisabled();
    expect(screen.getByRole("dialog")).not.toHaveTextContent(preview.workspaceRoot);
    fireEvent.click(button("Retry"));
    await waitFor(() => expect(button("Run once")).toBeEnabled());
    expect(screen.getByRole("dialog")).toHaveTextContent(preview.workspaceRoot);
    expect(button("Cancel")).toHaveFocus();
    fireEvent.click(button("Cancel"));
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
  });

  it("改选临时会话后忽略旧回执，普通会话不显示任务路由", async () => {
    const bridge = setup(false);
    const next = { ...preview, sessionId: another.id, createdAt: another.createdAt,
      taskId: "", routeId: "main", workspaceRoot: "D:/Second workspace" };
    let finish!: (value: AutomationTargetPreview) => void;
    bridge.getAutomationTarget.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(next);
    fireEvent.click(await screen.findByRole("button", { name: "Test run · Check" }));
    expect(bridge.getAutomationTarget).not.toHaveBeenCalled();
    const pick = button("Chat for this run · Check");
    fireEvent.click(pick);
    fireEvent.click(await screen.findByRole("button", { name: /· First/ }));
    expect(button("Run once")).toBeDisabled();
    fireEvent.click(pick);
    fireEvent.click(await screen.findByRole("button", { name: /· Second/ }));
    await waitFor(() => expect(button("Run once")).toBeEnabled());
    await act(async () => finish(preview));
    expect(screen.getByRole("dialog")).toHaveTextContent(next.workspaceRoot);
    expect(screen.getByRole("dialog")).not.toHaveTextContent(preview.workspaceRoot);
    expect(screen.getByRole("dialog")).not.toHaveTextContent(preview.taskId);
    fireEvent.click(button("Run once"));
    expect(bridge.runAutomationOnce).toHaveBeenCalledExactlyOnceWith({
      id: definition.id, updatedAt: definition.updatedAt, sessionId: another.id, testRun: true, expectedTarget: next,
    });
    await screen.findByText(/This run has ended./);
  });

  it("等待期间移除再恢复目标，原核对回执立即作废", async () => {
    const bridge = setup();
    let finish!: (value: AutomationTargetPreview) => void;
    bridge.getAutomationTarget.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    fireEvent.click(await screen.findByRole("button", { name: "Test run · Check" }));
    bridge.chats([]);
    bridge.chats([home]);
    await act(async () => finish(preview));
    expect(button("Run once")).toBeDisabled();
    expect(screen.getByRole("dialog")).not.toHaveTextContent(preview.workspaceRoot);
    expect(bridge.runAutomationOnce).not.toHaveBeenCalled();
  });
});
