// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BudgetApi, BudgetChange, BudgetTarget } from "../../../../../shared/budgetIpc";
import { createT } from "../../../lib/i18n";
import { BudgetProvider } from "../state/BudgetProvider";
import { BackgroundDialog } from "./BackgroundDialog";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const prompt = "  Check the build.\nReport only confirmed failures.  ";
const receipt = { jobId: "bg_123", sessionId: "new_chat", status: "working" };
const session = { id: receipt.sessionId, title: "Run", createdAt: 5, updatedAt: 7, messageCount: 2, workspaceRoot: "D:/Job" };
const button = (name: string) => screen.getByRole("button", { name });

function setup(root = "D:/Job") {
  let notify!: (event: BudgetChange) => void;
  let request!: (id: number) => void;
  let revision = 3;
  const client: BudgetApi = {
    getBudget: vi.fn(async (target: BudgetTarget) => ({ ok: true as const, budget: {
      target, revision, amount: target.kind === "background" ? "0.002" : "0", since: 1, priced: 1, pending: 0,
      unknown: 0, acknowledged: 0, warned: false, policy: { warnAt: null, stopAt: 0.004 },
    } })),
    updateBudget: vi.fn(),
    onBudgetChanged: (cb) => { notify = cb; return () => {}; },
  };
  const bridge = {
    watchAutomationDraft: vi.fn().mockResolvedValue(undefined),
    onAutomationCloseRequested: (cb: typeof request) => { request = cb; return vi.fn(); },
    confirmAutomationClose: vi.fn().mockResolvedValue(undefined),
    startBackgroundJob: vi.fn().mockResolvedValue(receipt),
    listSessions: vi.fn().mockResolvedValue([session]),
    onSessionsChanged: vi.fn((_cb: (rows: typeof session[]) => void) => vi.fn()),
  };
  vi.stubGlobal("innocencecode", bridge);
  const props = { onClose: vi.fn(), onOpenSession: vi.fn(), onManageModels: vi.fn(), t: createT("en-US") };
  const draw = (workspaceRoot: string) => <BudgetProvider client={client}>
    <BackgroundDialog {...props} workspaceRoot={workspaceRoot} />
  </BudgetProvider>;
  const page = render(draw(root));
  return { ...bridge, ...props, client, page, move: (path: string) => page.rerender(draw(path)),
    block: () => act(async () => notify({ event: "blocked", target: { kind: "background" }, reason: "price" })),
    closeWindow: (id: number) => act(() => request(id)), change: () =>
    act(async () => { revision++; notify({ event: "changed", target: { kind: "background" } }); }) };
}

async function review() {
  fireEvent.change(screen.getByRole("textbox", { name: "Task instructions" }), { target: { value: prompt } });
  await waitFor(() => expect(button("Review before starting")).toBeEnabled());
  fireEvent.click(button("Review before starting"));
}

describe("后台作业", () => {
  it("空白说明保留常驻标签和焦点，双主题占位提示使用不再降透明度的次级文字色", () => {
    setup();
    const field = screen.getByRole("textbox", { name: "Task instructions" });
    expect(field).toHaveValue("");
    expect(field).toHaveFocus();
    expect(field).toHaveAttribute("placeholder", "Describe this background job");
    expect(field.matches(".bj-dialog .bj-group > textarea")).toBe(true);
    const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "jobs.css"), "utf8");
    expect(css).toContain("--bj-sub: color-mix(in srgb, var(--color-foreground) 74%, var(--color-background))");
    expect(css).toMatch(/\.bj-group > textarea::placeholder\s*\{\s*color:\s*var\(--bj-sub\);\s*opacity:\s*1;/);
    expect(css).toContain("border-color: var(--color-accent)");
  });

  it("默认任务说明聚焦，空白和错误阈值不进入启动页，修改后取消先确认", async () => {
    const bridge = setup();
    const field = screen.getByRole("textbox", { name: "Task instructions" });
    expect(field).toHaveFocus();
    fireEvent.change(field, { target: { value: "  " } });
    await waitFor(() => expect(button("Review before starting")).toBeEnabled());
    fireEvent.click(button("Review before starting"));
    expect(field).toHaveAccessibleDescription("Enter the job instructions.");
    fireEvent.click(screen.getAllByRole("switch")[0]!);
    await review();
    expect(document.querySelector('[data-budget-field="warnAt"]')).toHaveFocus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(button("Keep editing")).toHaveFocus();
    fireEvent.click(button("Keep editing"));
    expect(screen.getByRole("textbox", { name: "Task instructions" })).toHaveValue(prompt);
    fireEvent.click(button("Cancel"));
    fireEvent.click(button("Discard"));
    expect(bridge.onClose).toHaveBeenCalledOnce();
    expect(bridge.startBackgroundJob).not.toHaveBeenCalled();
  });

  it("初始预算允许停止额为零，确认前和回执后都不自动打开会话", async () => {
    const bridge = setup();
    fireEvent.click(screen.getAllByRole("switch")[1]!);
    fireEvent.change(document.querySelector('[data-budget-field="stopAt"]')!, { target: { value: "0" } });
    await review();
    expect(button("Cancel")).toHaveFocus();
    expect(screen.getByRole("dialog")).toHaveTextContent("D:/Job");
    expect(bridge.startBackgroundJob).not.toHaveBeenCalled();
    fireEvent.click(button("Start job"));
    expect(await screen.findByRole("dialog", { name: "Background job submitted" })).toBeVisible();
    expect(bridge.startBackgroundJob).toHaveBeenCalledExactlyOnceWith(prompt, {
      workspaceRoot: "D:/Job", budget: { warnAt: null, stopAt: 0 },
    });
    expect(bridge.onOpenSession).not.toHaveBeenCalled();
    bridge.listSessions.mockResolvedValueOnce([]);
    fireEvent.click(button("Open chat"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not verify");
    expect(bridge.onOpenSession).not.toHaveBeenCalled();
    fireEvent.click(button("Open chat"));
    await waitFor(() => expect(bridge.onOpenSession).toHaveBeenCalledExactlyOnceWith(receipt.sessionId));
  });

  it("核对工作区或共用预算变动后需要重新确认；未绑定工作区显式传空串", async () => {
    const bridge = setup("");
    await review();
    expect(screen.getByRole("dialog")).toHaveTextContent("Dedicated temporary folder");
    bridge.move("D:/Different");
    expect(button("Start job")).toBeDisabled();
    fireEvent.click(button("Cancel"));
    expect(screen.getByRole("textbox", { name: "Task instructions" })).toHaveValue(prompt);
    bridge.move("");
    await review();
    await bridge.change();
    expect(button("Start job")).toBeDisabled();
    fireEvent.click(button("Cancel"));
    await review();
    fireEvent.click(button("Start job"));
    await screen.findByRole("dialog", { name: "Background job submitted" });
    expect(bridge.startBackgroundJob).toHaveBeenCalledExactlyOnceWith(prompt, { workspaceRoot: "" });
  });

  it("等待中锁定、保持焦点，缺少有效回执时只提供核对入口", async () => {
    const bridge = setup();
    let done!: (reply: unknown) => void;
    bridge.startBackgroundJob.mockImplementation(() => new Promise((resolve) => { done = resolve; }));
    await review();
    const control = button("Start job");
    fireEvent.click(control);
    fireEvent.click(control);
    expect(screen.getByRole("dialog")).toHaveFocus();
    fireEvent.keyDown(document, { key: "Escape" });
    bridge.closeWindow(7);
    expect(bridge.confirmAutomationClose).not.toHaveBeenCalled();
    expect(bridge.onClose).not.toHaveBeenCalled();
    await act(async () => done({ ...receipt, jobId: "" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Job start could not be confirmed.");
    expect(screen.queryByRole("button", { name: "Start job" })).toBeNull();
    expect(bridge.startBackgroundJob).toHaveBeenCalledOnce();
    expect(bridge.onOpenSession).not.toHaveBeenCalled();
  });

  it("已离开的弹窗不消费迟到回执，不自动启动第二次", async () => {
    const bridge = setup();
    let reject!: (error: Error) => void;
    bridge.startBackgroundJob.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
    await review();
    fireEvent.click(button("Start job"));
    bridge.page.unmount();
    await act(async () => reject(new Error("private")));
    expect(bridge.onOpenSession).not.toHaveBeenCalled();
    expect(bridge.onClose).not.toHaveBeenCalled();
    expect(bridge.startBackgroundJob).toHaveBeenCalledOnce();
  });

  it("打开前核实期间会话消失，以较新的通知为准", async () => {
    const bridge = setup();
    let answer!: (rows: typeof session[]) => void;
    bridge.listSessions.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    await review();
    fireEvent.click(button("Start job"));
    fireEvent.click(await screen.findByRole("button", { name: "Open chat" }));
    act(() => bridge.onSessionsChanged.mock.calls[0]![0]([]));
    await act(async () => answer([session]));
    expect(bridge.onOpenSession).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Could not verify");
    bridge.page.unmount();
    expect(bridge.onSessionsChanged.mock.results[0]!.value).toHaveBeenCalledOnce();
  });

  it("进入共用预算后退出只返回编辑页，不提交，保留任务说明和焦点", async () => {
    const bridge = setup();
    const field = screen.getByRole("textbox", { name: "Task instructions" });
    fireEvent.change(field, { target: { value: prompt } });
    await waitFor(() => expect(button("Review before starting")).toBeEnabled());
    const linked = () => document.querySelector<HTMLButtonElement>('[data-budget-scope="background"]')!;
    fireEvent.click(linked());
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.queryByTestId("background-dialog")).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(linked()).toHaveFocus());
    expect(screen.getByRole("textbox", { name: "Task instructions" })).toHaveValue(prompt);
    expect(bridge.startBackgroundJob).not.toHaveBeenCalled();
  });

  it("原生关闭请求不能启动等待确认的任务，确认放弃后仅答复当前请求", async () => {
    const bridge = setup();
    await review();
    bridge.closeWindow(3);
    expect(button("Keep editing")).toHaveFocus();
    fireEvent.click(button("Keep editing"));
    expect(bridge.confirmAutomationClose).not.toHaveBeenCalled();
    expect(bridge.onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Task instructions" })).toHaveValue(prompt);
    bridge.closeWindow(4);
    fireEvent.click(button("Discard"));
    expect(bridge.confirmAutomationClose).toHaveBeenCalledExactlyOnceWith(4);
    expect(bridge.onClose).toHaveBeenCalledOnce();
    expect(bridge.onManageModels).not.toHaveBeenCalled();
    expect(bridge.startBackgroundJob).not.toHaveBeenCalled();
  });

  it("原生关闭已提交的回执只关闭，不自动打开新会话", async () => {
    const bridge = setup();
    await review();
    fireEvent.click(button("Start job"));
    await screen.findByRole("dialog", { name: "Background job submitted" });
    bridge.closeWindow(6);
    expect(bridge.onClose).toHaveBeenCalledOnce();
    expect(bridge.confirmAutomationClose).toHaveBeenCalledExactlyOnceWith(6);
    expect(bridge.onOpenSession).not.toHaveBeenCalled();
    expect(bridge.startBackgroundJob).toHaveBeenCalledOnce();
  });

  it("原生关闭逐层核对共用预算与作业说明，取消任何一层都不继续退出", async () => {
    const bridge = setup();
    fireEvent.change(screen.getByRole("textbox", { name: "Task instructions" }), { target: { value: prompt } });
    await waitFor(() => expect(button("Review before starting")).toBeEnabled());
    fireEvent.click(document.querySelector('[data-budget-scope="background"]')!);
    fireEvent.change(document.querySelector('[data-budget-field="stopAt"]')!, { target: { value: "0.5" } });
    bridge.closeWindow(11);
    expect(screen.getByTestId("budget-cancel")).toHaveFocus();
    fireEvent.click(screen.getByTestId("budget-cancel"));
    expect(document.querySelector('[data-budget-field="stopAt"]')).toHaveValue("0.5");
    bridge.closeWindow(12);
    fireEvent.click(screen.getByTestId("budget-discard"));
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(button("Keep editing")).toHaveFocus();
    expect(bridge.confirmAutomationClose).not.toHaveBeenCalled();
    fireEvent.click(button("Keep editing"));
    expect(screen.getByRole("textbox", { name: "Task instructions" })).toHaveValue(prompt);
    expect(bridge.client.updateBudget).not.toHaveBeenCalled();
    expect(bridge.startBackgroundJob).not.toHaveBeenCalled();
    expect(bridge.onClose).not.toHaveBeenCalled();
    expect(bridge.watchAutomationDraft).toHaveBeenCalledExactlyOnceWith(true);
  });

  it("查看缺价模型前确认放弃作业，原生关闭不执行旧的管理模型动作", async () => {
    const bridge = setup();
    fireEvent.change(screen.getByRole("textbox", { name: "Task instructions" }), { target: { value: prompt } });
    await bridge.block();
    fireEvent.click(document.querySelector('[data-budget-scope="background"]')!);
    fireEvent.click(await screen.findByTestId("budget-manage"));
    expect(button("Keep editing")).toHaveFocus();
    expect(bridge.onManageModels).not.toHaveBeenCalled();
    bridge.closeWindow(15);
    fireEvent.click(button("Discard"));
    expect(bridge.onManageModels).not.toHaveBeenCalled();
    expect(bridge.confirmAutomationClose).toHaveBeenCalledExactlyOnceWith(15);
    expect(bridge.startBackgroundJob).not.toHaveBeenCalled();
  });

  it("实时预算重读时说明和输入焦点保留，核对完成前无法继续", async () => {
    const bridge = setup();
    await waitFor(() => expect(button("Review before starting")).toBeEnabled());
    const input = screen.getByRole("textbox", { name: "Task instructions" });
    fireEvent.change(input, { target: { value: prompt } });
    const snapshot = await bridge.client.getBudget({ kind: "background" });
    let finish!: () => void;
    vi.mocked(bridge.client.getBudget).mockImplementationOnce(() => new Promise((resolve) => {
      finish = () => resolve(snapshot);
    }));
    await bridge.change();
    expect(button("Review before starting")).toBeDisabled();
    expect(input).toHaveValue(prompt);
    expect(input).toHaveFocus();
    await act(async () => finish());
    expect(button("Review before starting")).toBeEnabled();
    expect(input).toHaveFocus();
  });
});
