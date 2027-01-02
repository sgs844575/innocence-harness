// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationApi, AutomationCandidate, AutomationDefinition } from "../../../../../shared/automationIpc";
import { createT } from "../../../lib/i18n";
import type { AutomationEditorProps, LeaveGuard } from "../contracts";
import { AutomationEditor } from "./AutomationEditor";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const chat = { value: "session_1234", title: "project · session_1234 · Work", label: "project · 1234 · Work",
  project: "project", chatName: "Work", createdAt: 2, path: "/project" };
const candidate: AutomationCandidate = {
  trigger: { kind: "manual", expression: "Manual" },
  actions: [{ kind: "run-command", command: "Check text." }], constraints: [], reviewSummary: "Check",
};
const item: AutomationDefinition = {
  id: "task", name: "Before", candidate, targetSessionId: chat.value, runCount: 3,
  enabled: true, createdAt: 1, updatedAt: 5, maxRuns: 9,
};
const generated: AutomationCandidate = {
  trigger: { kind: "schedule", expression: "Every 3 hours", everyMs: 10_800_000 },
  actions: [{ kind: "review", command: "Review files." }], constraints: ["Read only."], reviewSummary: "Report changes.",
};
const latest = { ...item, updatedAt: 6, name: "Latest" };

function setup(props: Partial<AutomationEditorProps> = {}, settings?: object) {
  const bridge = {
    getHarnessSettings: vi.fn().mockResolvedValue(settings),
    listAutomations: vi.fn<AutomationApi["listAutomations"]>().mockResolvedValue([latest]),
    generateAutomationCandidate: vi.fn<AutomationApi["generateAutomationCandidate"]>().mockResolvedValue(generated),
    saveAutomation: vi.fn<AutomationApi["saveAutomation"]>().mockResolvedValue({ ok: true, definition: latest }),
  };
  vi.stubGlobal("innocencecode", bridge);
  const guardRef = createRef<LeaveGuard>();
  const onSaved = vi.fn();
  const onBack = vi.fn();
  const input = {
    sessions: { targets: [chat], phase: "ready" as const, retry: vi.fn() },
    guardRef, onSaved, onBack, t: createT("en-US"), ...props,
  };
  const view = render(<AutomationEditor {...input} />);
  return { bridge, onSaved, onBack, guardRef, unmount: view.unmount,
    update(next: Partial<AutomationEditorProps>) { view.rerender(<AutomationEditor {...input} {...next} />); } };
}

const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const field = (name: string) => screen.getByTestId("automation-editor-" + name);
const change = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const modal = () => within(screen.getByRole("dialog"));
const saveKey = (props = {}) => fireEvent.keyDown(field("name"), { key: "s", ctrlKey: true, ...props });

describe("自动化编辑器", () => {
  it("首次出错定位，动作增删排序、约束和新建独立目标，预览后才主动保存", async () => {
    const { bridge, onSaved } = setup();
    expect(field("name")).toHaveFocus();
    expect(screen.getByRole("switch")).not.toBeChecked();
    click("Save");
    expect(field("name")).toHaveFocus();
    expect(field("name")).toHaveAccessibleDescription("Enter a name.");
    expect(bridge.saveAutomation).not.toHaveBeenCalled();
    change("name", "Task");
    click("Recurring");
    click("Save");
    expect(button("Destination")).toHaveFocus();
    click("Destination");
    click("New empty workspace");
    change("interval", "2");
    change("action-0", "Check.");
    click("Add action");
    expect(field("action-1")).toHaveFocus();
    click("Action type 2");
    click("Notify on success");
    change("action-1", "Ready");
    click("Move up 2");
    expect(field("action-0")).toHaveFocus();
    expect(field("action-0")).toHaveValue("Ready");
    click("Delete 1");
    expect(field("action-0")).toHaveFocus();
    click("Add constraint");
    expect(field("rule-0")).toHaveFocus();
    click("Delete constraint 1");
    expect(button("Add constraint")).toHaveFocus();
    change("summary", "Review");
    click("Preview");
    expect(modal().getByText("Every 2 hours")).toBeVisible();
    expect(modal().getByRole("button", { name: "Keep editing" })).toHaveFocus();
    expect(bridge.saveAutomation).not.toHaveBeenCalled();
    click("Keep editing");
    await waitFor(() => expect(button("Preview")).toHaveFocus());
    saveKey({ isComposing: true });
    saveKey({ repeat: true });
    saveKey({ altKey: true });
    saveKey({ altKey: true, shiftKey: true });
    saveKey({ metaKey: true });
    expect(bridge.saveAutomation).not.toHaveBeenCalled();
    saveKey();
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(latest));
    expect(bridge.saveAutomation).toHaveBeenCalledWith({
      name: "Task", enabled: false, maxRuns: 1, target: { kind: "independent" },
      candidate: { ...candidate, trigger: { expression: "Every 120 minutes", kind: "schedule", everyMs: 7_200_000 },
        reviewSummary: "Review", actions: [{ kind: "run-command", command: "Check." }] },
    });
  });

  it("旧表达式可保留与显式改写，循环的检查单、时间、会话与规则只读", async () => {
    const legacy: AutomationDefinition = { ...item, candidate: { ...candidate, trigger: { kind: "idle", expression: "old" } } };
    const view = setup({ item: legacy });
    expect(screen.getByText("old")).toBeVisible();
    click("Set interval");
    expect(button("System idle")).toHaveAttribute("aria-pressed", "true");
    click("Keep original");
    click("Save");
    await waitFor(() => expect(view.bridge.saveAutomation).toHaveBeenCalledWith(expect.objectContaining({
      id: item.id, expectedUpdatedAt: item.updatedAt, candidate: legacy.candidate,
    })));
    view.unmount();
    setup({ item: { ...legacy, loop: { loopFile: "docs/check.md", pacing: { minMs: 120_000 } } } });
    expect(screen.getByText("docs/check.md")).toBeVisible();
    expect(screen.getByText("2 minutes – 30 minutes")).toBeVisible();
    expect(field("action-0")).toBeDisabled();
    expect(field("summary")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Generate draft" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Destination" })).toBeNull();
  });

  it("内外部切页共用放弃确认，Esc 先收起弹层再退回并清理 guard", async () => {
    const { onBack, guardRef, unmount } = setup({ item });
    change("name", "Edit");
    fireEvent.keyDown(field("name"), { key: "Escape" });
    expect(button("Keep editing")).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(field("name")).toHaveFocus());
    expect(onBack).not.toHaveBeenCalled();
    const proceed = vi.fn();
    const second = vi.fn();
    act(() => { guardRef.current!(proceed); guardRef.current!(second); });
    expect(button("Keep editing")).toHaveFocus();
    click("Discard draft");
    expect(proceed).toHaveBeenCalledOnce();
    expect(second).not.toHaveBeenCalled();
    expect(onBack).not.toHaveBeenCalled();
    unmount();
    expect(guardRef.current).toBeNull();
  });

  it("刷新计数不覆盖用户输入，过期保存不覆盖最新版本，只有明确放弃才重载", async () => {
    const { bridge, update } = setup({ item });
    change("name", "Local");
    update({ item: { ...item, runCount: 9 } });
    expect(field("name")).toHaveValue("Local");
    expect(screen.getByText(/9 started/)).toBeVisible();
    bridge.saveAutomation.mockResolvedValueOnce({ ok: false, reason: "stale" });
    click("Save");
    await waitFor(() => expect(button("View latest")).toHaveFocus());
    click("View latest");
    expect(modal().getByText("Latest")).toBeVisible();
    expect(button("Keep editing")).toHaveFocus();
    click("Keep editing");
    expect(field("name")).toHaveValue("Local");
    saveKey();
    expect(bridge.saveAutomation).toHaveBeenCalledTimes(1);
    click("View latest");
    click("Discard draft and reload");
    await waitFor(() => expect(field("name")).toHaveValue("Latest"));
    await waitFor(() => expect(field("name")).toHaveFocus());
    click("Save");
    expect(bridge.saveAutomation).toHaveBeenLastCalledWith(expect.objectContaining({ expectedUpdatedAt: latest.updatedAt }));
  });

  it("在途改名或停用须单独确认，默认继续编辑，不作用于后来的运行", async () => {
    const running: AutomationDefinition = { ...item, latestRun: { status: "running", id: "one", sessionId: chat.value, reservedAt: 99, trigger: "manual" } };
    const { bridge, update } = setup({ item: running });
    change("name", "Another");
    click("Save");
    expect(button("Keep editing")).toHaveFocus();
    click("Keep editing");
    fireEvent.click(screen.getByRole("switch"));
    click("Save");
    expect(screen.getByRole("dialog", { name: "Disable and cancel this run?" })).toBeVisible();
    update({ item: { ...running, latestRun: { ...running.latestRun!, id: "two" } } });
    click("Disable and save");
    expect(bridge.saveAutomation).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("The run status changed");
    click("Save");
    click("Disable and save");
    await waitFor(() => expect(bridge.saveAutomation).toHaveBeenCalledOnce());
    expect(bridge.saveAutomation).toHaveBeenCalledWith(expect.objectContaining({ expectedActiveRunId: "two" }));
  });

  it("主机提示运行状态过期时保留输入，修订失败与任务删除分开", async () => {
    const { bridge } = setup({ item, t: createT("zh-CN") });
    bridge.saveAutomation.mockResolvedValueOnce({ ok: false, reason: "runChanged" });
    bridge.listAutomations.mockResolvedValueOnce([{ ...item, runCount: 5 }]);
    change("name", "草稿");
    click("保存");
    expect(await screen.findByRole("alert")).toHaveTextContent("运行状态已变化，请核对后重试");
    expect(field("name")).toHaveValue("草稿");
    expect(bridge.listAutomations).toHaveBeenCalledOnce();
    expect(screen.getByText(/已启动 5 次/)).toBeVisible();
  });

  it("冲突重读失败可重试，任务已删除时保留草稿且不能重提", async () => {
    const { bridge } = setup({ item });
    bridge.saveAutomation.mockResolvedValueOnce({ ok: false, reason: "stale" });
    bridge.listAutomations.mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce([]);
    change("name", "Local");
    click("Save");
    await waitFor(() => expect(button("Try again")).toHaveFocus());
    click("Try again");
    expect(await screen.findByText(/This automation was deleted/)).toBeVisible();
    expect(field("name")).toHaveValue("Local");
    saveKey();
    expect(bridge.saveAutomation).toHaveBeenCalledOnce();
  });

  it("过期目标与读取失败不会自动切换到其他会话，重试后必须重新核对", () => {
    const retry = vi.fn();
    const { bridge, update } = setup({ item, sessions: { targets: [], phase: "failed", retry } });
    click("Try again");
    expect(retry).toHaveBeenCalledOnce();
    update({ item: { ...item, targetUnavailable: true }, sessions: { targets: [chat], phase: "ready", retry } });
    expect(screen.getByText(/original chat is unavailable/)).toBeVisible();
    click("Save");
    expect(bridge.saveAutomation).not.toHaveBeenCalled();
  });

  it("打开编辑页后首次加载的会话暂时消失，同编号重现需要明确重选", async () => {
    const { bridge, update } = setup({ item, sessions: { targets: [], phase: "loading", retry() {} } });
    const first = { targets: [{ ...chat, generation: 1 }], phase: "ready" as const, retry() {} };
    update({ sessions: first });
    change("name", "Updated");
    update({ sessions: { ...first, targets: [] } });
    update({ sessions: { ...first, targets: [{ ...chat, generation: 2 }] } });
    click("Save");
    expect(bridge.saveAutomation).not.toHaveBeenCalled();
    expect(button("Target chat")).toHaveFocus();
    expect(screen.getByText(/selected chat changed/)).toBeVisible();
    click("Target chat");
    click(chat.label);
    click("Save");
    await waitFor(() => expect(bridge.saveAutomation).toHaveBeenCalledWith(expect.objectContaining({
      name: "Updated", target: { kind: "session", sessionId: chat.value },
    })));
  });

  it("保存锁定，异常不泄漏，保留草稿且卸载后忽略迟到结果", async () => {
    const { bridge, onSaved, unmount } = setup({ item });
    let complete!: (value: { ok: true; definition: AutomationDefinition }) => void;
    bridge.saveAutomation.mockRejectedValueOnce(new Error("private")).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
    change("name", "Mine");
    click("Save");
    expect(await screen.findByRole("alert")).not.toHaveTextContent("private");
    expect(field("name")).toHaveValue("Mine");
    click("Save");
    expect(field("name")).toBeDisabled();
    saveKey();
    expect(bridge.saveAutomation).toHaveBeenCalledTimes(2);
    unmount();
    await act(async () => complete({ ok: true, definition: latest }));
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe("生成草案", () => {
  it("生成入口不自动调用，失败后保留需求，应用只改规则，保存再提交", async () => {
    const { bridge } = setup({ item, generate: true });
    const generate = bridge.generateAutomationCandidate;
    expect(modal().getByText(/may incur charges/)).toBeVisible();
    expect(generate).not.toHaveBeenCalled();
    expect(field("request")).toHaveFocus();
    click("Generate draft");
    expect(generate).not.toHaveBeenCalled();
    generate.mockRejectedValueOnce(new Error("private"));
    change("request", "Review only");
    click("Generate draft");
    expect(await screen.findByRole("alert")).toHaveTextContent(/Could not generate/);
    expect(field("request")).toHaveValue("Review only");
    expect(document.body).not.toHaveTextContent("private");
    click("Generate draft");
    expect(await screen.findByText("Review files.")).toBeVisible();
    expect(modal().getByRole("region")).toHaveFocus();
    click("Edit request");
    expect(field("request")).toHaveValue("Review only");
    click("Generate draft");
    fireEvent.click(await screen.findByRole("button", { name: "Apply to draft" }));
    expect(bridge.saveAutomation).not.toHaveBeenCalled();
    expect(field("name")).toHaveValue("Before");
    expect(field("action-0")).toHaveValue("Review files.");
    expect(field("rule-0")).toHaveValue("Read only.");
    expect(field("summary")).toHaveValue("Report changes.");
    click("Save");
    expect(bridge.saveAutomation).toHaveBeenCalledWith({
      id: item.id, expectedUpdatedAt: 5, expectedActiveRunId: null, name: "Before", target: { kind: "session", sessionId: chat.value },
      enabled: true, maxRuns: 9, candidate: generated,
    });
  });

  it("明确不支持生成时保留手工编辑", async () => {
    const { bridge } = setup({ generate: true }, { profiles: [], activeModel: "", activeProfileId: "" });
    await waitFor(() => expect(button("Generate draft")).toBeDisabled());
    expect(bridge.generateAutomationCandidate).not.toHaveBeenCalled();
    click("Cancel");
    expect(field("name")).toBeEnabled();
  });

  it("生成期间不得重复请求，可主动取消，回执缺失保留需求", async () => {
    const { bridge } = setup({ item, generate: true });
    let resolve!: (candidate: AutomationCandidate) => void;
    bridge.generateAutomationCandidate.mockImplementationOnce(() => new Promise(end => { resolve = end; }));
    change("request", "Keep me");
    click("Generate draft");
    expect(button("Cancel")).toHaveFocus();
    expect(button("Generating…")).toBeDisabled();
    fireEvent.click(button("Generating…"));
    expect(field("request")).toBeDisabled();
    expect(bridge.generateAutomationCandidate).toHaveBeenCalledOnce();
    await act(async () => resolve(undefined as unknown as AutomationCandidate));
    expect(screen.getByRole("alert")).toHaveTextContent(/Could not generate/);
    expect(field("request")).toHaveValue("Keep me");
    expect(field("request")).toHaveFocus();
  });
});
