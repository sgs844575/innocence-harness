// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationApi, AutomationCandidate, AutomationDefinition, AutomationTargetPreview } from "../../../../../shared/automationIpc";
import { createT } from "../../../lib/i18n";
import type { LeaveGuard } from "../contracts";
import { AutomationEditor } from "./AutomationEditor";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const chat = { value: "session", title: "cached · session · Name", label: "cached · sion · Name",
  project: "cached", chatName: "Name", createdAt: 3, path: "/cached" };
const verified: AutomationTargetPreview = {
  sessionId: chat.value, createdAt: 3, workspaceRoot: "/verified", taskId: "task-42", routeId: "route-5", workspaceId: "opaque",
};
const candidate: AutomationCandidate = {
  trigger: { kind: "manual", expression: "Manual" }, actions: [{ kind: "review", command: "Review" }],
  constraints: [], reviewSummary: "Review",
};
const item: AutomationDefinition = {
  id: "task", name: "Original", candidate, enabled: true, createdAt: 1, updatedAt: 2, runCount: 1, targetSessionId: chat.value,
};
const running: AutomationDefinition = {
  ...item, runCount: 2,
  latestRun: { id: "active", sessionId: chat.value, status: "running", reservedAt: 8, trigger: "manual" },
};
const newer = { ...item, updatedAt: 3, name: "Newer" };
const newest = { ...item, updatedAt: 4, name: "Newest" };
function pending<T>() {
  let resolve!: (result: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

function setup(options: { generate?: boolean; target?: AutomationApi["getAutomationTarget"] } = {}) {
  const guardRef = createRef<LeaveGuard>();
  let close!: (id: number) => void;
  const bridge = {
    getAutomationTarget: options.target,
    listAutomations: vi.fn<AutomationApi["listAutomations"]>().mockResolvedValue([running]),
    saveAutomation: vi.fn<AutomationApi["saveAutomation"]>().mockResolvedValue({ ok: true, definition: item }),
    generateAutomationCandidate: vi.fn<AutomationApi["generateAutomationCandidate"]>(),
    cancelAutomationCandidate: vi.fn<AutomationApi["cancelAutomationCandidate"]>().mockResolvedValue(undefined),
    onAutomationCloseRequested: (fn: (id: number) => void) => { close = fn; return () => {}; },
    watchAutomationDraft: vi.fn<AutomationApi["watchAutomationDraft"]>().mockResolvedValue(undefined),
    confirmAutomationClose: vi.fn<AutomationApi["confirmAutomationClose"]>().mockResolvedValue(undefined),
  };
  vi.stubGlobal("innocencecode", bridge);
  const props = {
    guardRef, item, generate: options.generate, t: createT("en-US"), onSaved: vi.fn(), onBack: vi.fn(),
    sessions: { phase: "ready" as const, targets: [chat], retry: vi.fn() },
  };
  const view = render(<AutomationEditor {...props} />);
  return {
    ...bridge, guardRef, unmount: view.unmount, close: (id: number) => close(id),
    update: (next: AutomationDefinition) => view.rerender(<AutomationEditor {...props} item={next} />),
  };
}

const field = (name: string) => screen.getByTestId("automation-editor-" + name);
const edit = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const saveKey = () => fireEvent.keyDown(field("name"), { key: "s", ctrlKey: true });

describe("核对真实运行目标", () => {
  it("核对期间和失败时暂停保存，按已显示的完整工作区和任务路由提交", async () => {
    const first = pending<AutomationTargetPreview>();
    const target = vi.fn<AutomationApi["getAutomationTarget"]>().mockReturnValueOnce(first.promise).mockResolvedValue(verified);
    const host = setup({ target });
    expect(target).toHaveBeenCalledWith(chat.value);
    expect(button("Save")).toBeDisabled();
    edit("name", "Keep");
    saveKey();
    expect(host.saveAutomation).not.toHaveBeenCalled();
    await act(async () => first.reject(new Error("sensitive")));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not verify");
    expect(button("Try again")).toHaveFocus();
    expect(document.body).not.toHaveTextContent("sensitive");
    expect(button("Save")).toBeDisabled();
    saveKey();
    expect(button("Try again")).toHaveFocus();
    click("Try again");
    expect(await screen.findByText(verified.workspaceRoot)).toBeVisible();
    expect(button("Target chat")).toHaveFocus();
    expect(document.body).toHaveTextContent(verified.taskId);
    expect(document.body).toHaveTextContent(verified.routeId);
    expect(document.body).not.toHaveTextContent(verified.workspaceId);
    click("Preview");
    expect(within(screen.getByRole("dialog")).getByText(verified.workspaceRoot)).toBeVisible();
    click("Keep editing");
    click("Save");
    expect(host.saveAutomation).toHaveBeenCalledWith(expect.objectContaining({ expectedTarget: verified, name: "Keep" }));
  });

  it("旧工作区已失效时自动重查，重新保存才提交新的核验结果", async () => {
    const target = vi.fn<AutomationApi["getAutomationTarget"]>().mockResolvedValueOnce(verified)
      .mockResolvedValue({ ...verified, workspaceRoot: "/changed", routeId: "route-6" });
    const host = setup({ target });
    host.saveAutomation.mockResolvedValueOnce({ ok: false, reason: "target" });
    await screen.findByText(verified.workspaceRoot);
    edit("name", "Retain");
    click("Save");
    expect(await screen.findByText("/changed")).toBeVisible();
    expect(field("name")).toHaveValue("Retain");
    expect(host.saveAutomation).toHaveBeenCalledOnce();
    click("Save");
    expect(host.saveAutomation).toHaveBeenLastCalledWith(expect.objectContaining({
      expectedTarget: { ...verified, workspaceRoot: "/changed", routeId: "route-6" },
    }));
  });

  it("比较保存版本时也显示实际目录，不能把缓存路径当作工作区证据", async () => {
    const host = setup({ target: async () => verified });
    await screen.findByText(verified.workspaceRoot);
    edit("name", "Local");
    host.update(newer);
    click("View latest");
    const compare = within(screen.getByRole("dialog"));
    expect(await compare.findByText(verified.workspaceRoot)).toBeVisible();
    expect(screen.getByRole("dialog")).toHaveTextContent(verified.routeId);
    expect(compare.queryByText(chat.title)).toBeNull();
  });

  it.each(["Choose at run time", "New empty workspace"])("切换到 %s 后丢弃晚到目标", async choice => {
    const first = pending<AutomationTargetPreview>();
    const host = setup({ target: () => first.promise });
    click("Destination");
    click(choice);
    await act(async () => first.resolve(verified));
    expect(screen.queryByText(verified.workspaceRoot)).toBeNull();
    click("Save");
    expect(host.saveAutomation).toHaveBeenCalledOnce();
    expect(host.saveAutomation.mock.calls[0]![0]).not.toHaveProperty("expectedTarget");
  });
});

describe("重读运行状态与冲突版本", () => {
  it("同版本只刷新进度，失败重试后要求重新确认当前运行", async () => {
    const host = setup();
    host.saveAutomation.mockResolvedValueOnce({ ok: false, reason: "runChanged" });
    host.listAutomations.mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce([{ ...running, name: "Ignore" }]);
    edit("name", "Local");
    click("Save");
    await waitFor(() => expect(button("Try again")).toHaveFocus());
    expect(button("Save")).toBeDisabled();
    click("Try again");
    expect(await screen.findByText(/The run status changed/)).toBeVisible();
    expect(screen.getByText(/2 started/)).toBeVisible();
    expect(screen.getByText("Original")).toBeVisible();
    expect(field("name")).toHaveValue("Local");
    expect(host.saveAutomation).toHaveBeenCalledOnce();
    click("Save");
    expect(button("Keep editing")).toHaveFocus();
    click("Cancel run and save");
    expect(host.saveAutomation).toHaveBeenLastCalledWith(expect.objectContaining({ name: "Local", expectedActiveRunId: "active" }));
  });

  it("定义也有变化时进入冲突，比较中出现新版本不得载入旧副本", async () => {
    const host = setup();
    host.saveAutomation.mockResolvedValueOnce({ ok: false, reason: "runChanged" });
    host.listAutomations.mockResolvedValueOnce([newer]).mockResolvedValue([newest]);
    edit("name", "Local");
    click("Save");
    await waitFor(() => expect(button("View latest")).toHaveFocus());
    expect(button("Save")).toBeDisabled();
    click("View latest");
    expect(screen.getByText("Newer")).toBeVisible();
    host.update(newest);
    await waitFor(() => expect(button("View latest")).toHaveFocus());
    expect(field("name")).toHaveValue("Local");
    click("View latest");
    expect(screen.getByText("Newest")).toBeVisible();
    click("Discard draft and reload");
    await waitFor(() => expect(field("name")).toHaveValue("Newest"));
  });

  it("放弃前再读，比较期间未收到通知也不丢稿", async () => {
    const host = setup();
    host.listAutomations.mockResolvedValue([newest]);
    edit("name", "Unsaved");
    host.update(newer);
    click("View latest");
    click("Discard draft and reload");
    await waitFor(() => expect(button("View latest")).toHaveFocus());
    expect(field("name")).toHaveValue("Unsaved");
    click("View latest");
    expect(screen.getByText("Newest")).toBeVisible();
  });

  it("比较期间确认已发出又收到更高版本，旧读取不能覆盖最新通知", async () => {
    const host = setup();
    const read = pending<AutomationDefinition[]>();
    host.listAutomations.mockReturnValueOnce(read.promise);
    edit("name", "Unsaved");
    host.update(newer);
    click("View latest");
    click("Discard draft and reload");
    host.update(newest);
    await act(async () => read.resolve([newer]));
    expect(button("View latest")).toHaveFocus();
    expect(field("name")).toHaveValue("Unsaved");
    click("View latest");
    expect(screen.getByText("Newest")).toBeVisible();
  });

  it("同版本重查排队状态后，原列表换引用也不退回未运行", async () => {
    const host = setup();
    host.saveAutomation.mockResolvedValueOnce({ ok: false, reason: "runChanged" });
    host.listAutomations.mockResolvedValueOnce([{ ...running, runCount: 1, latestRun: { ...running.latestRun!, status: "reserved" } }]);
    edit("name", "Unsaved");
    click("Save");
    await screen.findByText(/The run status changed/);
    host.update({ ...item });
    click("Save");
    expect(button("Keep editing")).toHaveFocus();
    expect(host.saveAutomation).toHaveBeenCalledOnce();
  });
});

describe("中止生成", () => {
  it.each(["Cancel", "Close", "Escape"])("%s 立刻打断并保留需求，旧请求不能覆盖下一次生成", async action => {
    const host = setup({ generate: true });
    const first = pending<AutomationCandidate>();
    const second = pending<AutomationCandidate>();
    host.generateAutomationCandidate.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    host.cancelAutomationCandidate.mockRejectedValueOnce(new Error("private"));
    edit("request", "Review");
    click("Generate draft");
    const id = host.generateAutomationCandidate.mock.calls[0]![1];
    expect(id).toBeTruthy();
    if (action === "Escape") fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    else click(action);
    expect(host.cancelAutomationCandidate).toHaveBeenCalledWith(id);
    await waitFor(() => expect(button("Generate draft")).toHaveFocus());
    click("Generate draft");
    expect(field("request")).toHaveValue("Review");
    click("Generate draft");
    expect(host.generateAutomationCandidate.mock.calls[1]![1]).not.toBe(id);
    await act(async () => first.resolve({ ...candidate, reviewSummary: "Stale" }));
    expect(field("request")).toBeDisabled();
    expect(document.body).not.toHaveTextContent("Stale");
    await act(async () => second.resolve(candidate));
    expect(button("Apply to draft")).toBeVisible();
    expect(host.cancelAutomationCandidate).toHaveBeenCalledOnce();
  });

  it("卸载中止仅本次生成，迟到报错不会带回弹窗", async () => {
    const host = setup({ generate: true });
    const first = pending<AutomationCandidate>();
    host.generateAutomationCandidate.mockReturnValue(first.promise);
    edit("request", "Review");
    click("Generate draft");
    host.unmount();
    expect(host.cancelAutomationCandidate).toHaveBeenCalledOnce();
    await act(async () => first.reject(new Error("private")));
    expect(document.body).not.toHaveTextContent("private");
  });

  it("退出先发送关闭回执再撤销草稿登记，不等挂起模型", async () => {
    const host = setup({ generate: true });
    host.generateAutomationCandidate.mockReturnValue(pending<AutomationCandidate>().promise);
    edit("request", "Review");
    click("Generate draft");
    act(() => host.close(4));
    expect(host.confirmAutomationClose).toHaveBeenCalledWith(4);
    expect(host.cancelAutomationCandidate).toHaveBeenCalledOnce();
    expect(host.watchAutomationDraft).toHaveBeenLastCalledWith(false);
    expect(host.confirmAutomationClose.mock.invocationCallOrder[0]).toBeLessThan(host.watchAutomationDraft.mock.invocationCallOrder.at(-1)!);
  });

  it("外部切页中止生成，但未保存的操作仍需用户确认", () => {
    const host = setup();
    host.generateAutomationCandidate.mockReturnValue(pending<AutomationCandidate>().promise);
    edit("name", "Draft");
    click("Generate draft");
    edit("request", "Review");
    click("Generate draft");
    const proceed = vi.fn();
    act(() => host.guardRef.current!(proceed));
    expect(host.cancelAutomationCandidate).toHaveBeenCalledOnce();
    expect(proceed).not.toHaveBeenCalled();
    expect(button("Keep editing")).toHaveFocus();
    click("Discard draft");
    expect(proceed).toHaveBeenCalledOnce();
  });
});
