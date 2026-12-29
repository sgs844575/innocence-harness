// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AutomationRunLocation, AutomationRunView } from "../../../../../shared/automationIpc";
import { automationHistoryEnUS, automationHistoryZhCN } from "../../../lib/automationHistoryI18n";
import { automationZhCN } from "../../../lib/automationI18n";
import type { AutomationHistoryProps } from "../contracts";
import { AutomationHistory } from "./AutomationHistory";

const api = vi.hoisted(() => ({ automationHistory: vi.fn(), locateAutomationRun: vi.fn() }));
vi.mock("../../../lib/ipc", () => ({ api }));
const dictionary = (data: Record<string, string>) => (key: string) => data[key] ?? key;
const target = { value: "original", title: "project · original · Before", label: "Before", chatName: "Before", project: "project" };
const props: AutomationHistoryProps = {
  t: dictionary(automationHistoryZhCN),
  sessions: { phase: "ready", targets: [target, { ...target, value: "now", label: "New target" }], retry: vi.fn() },
  item: {
    id: "saved", name: "Run report", createdAt: 1, updatedAt: 2, enabled: true, runCount: 40, maxRuns: 50,
    targetSessionId: "now", candidate: { trigger: { kind: "manual", expression: "manual" }, reviewSummary: "Report",
      actions: [{ kind: "review", command: "Report changes." }], constraints: [] },
  },
  onBack: vi.fn(), onEdit: vi.fn(), onTrial: vi.fn(), onNavigate: vi.fn(), trialDisabled: false,
};
const done: AutomationRunView = {
  id: "run", sessionId: target.value, status: "completed", trigger: "manual", reservedAt: 0, startedAt: 0, endedAt: 1,
};
const found: AutomationRunLocation = {
  kind: "turn", sessionId: done.sessionId, messageId: "message", turn: 3, fileCount: 2, partial: false, changes: "files",
};
const task: AutomationRunLocation = { kind: "task", taskId: "task", routeId: "work", sessionId: done.sessionId };
const button = (name: string) => screen.getByRole("button", { name });
const find = (name: string) => screen.findByRole("button", { name });

beforeEach(() => {
  vi.clearAllMocks();
  api.automationHistory.mockReset().mockResolvedValue([done]);
  api.locateAutomationRun.mockReset().mockResolvedValue(found);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("自动化运行历史", () => {
  it("按原会话定位并在跳转前重核，重载后的助手消息标识可变，等待时不能重复点击", async () => {
    let reply!: (result: AutomationRunLocation) => void;
    api.locateAutomationRun.mockResolvedValueOnce(found).mockReturnValueOnce(new Promise((resolve) => { reply = resolve; }));
    render(<AutomationHistory {...props} />);
    const review = await find("审查本轮");
    expect(screen.queryByRole("main")).toBeNull();
    expect(button("返回自动化")).toHaveFocus();
    expect(screen.getByText("已用 40 / 50 次")).toBeVisible();
    expect(screen.getByText("Before")).toBeVisible();
    expect(screen.queryByText("New target")).toBeNull();
    expect(screen.getByText("第 3 轮")).toBeVisible();
    expect(screen.getByText("已计次")).toBeVisible();
    expect(screen.getByText("2 个文件")).toBeVisible();
    fireEvent.click(review);
    fireEvent.click(review);
    expect(api.locateAutomationRun).toHaveBeenCalledTimes(2);
    expect(api.locateAutomationRun).toHaveBeenLastCalledWith(props.item.id, done.id);
    expect(props.onNavigate).not.toHaveBeenCalled();
    const fresh = { ...found, messageId: "rebuilt", turn: 4 };
    await act(async () => reply(fresh));
    expect(props.onNavigate).toHaveBeenCalledExactlyOnceWith({ id: "saved", runId: "run", mode: "review", location: fresh });
  });

  it("区分部分证据、完整空记录、无法核实的原件、失效位置与任务审查", async () => {
    const locations: AutomationRunLocation[] = [
      { ...found, partial: true }, { ...found, changes: "empty", fileCount: 0 },
      { ...found, changes: "unverified", partial: true, fileCount: 0 },
      { kind: "unavailable", reason: "target" }, { kind: "unavailable", reason: "unverified" }, task,
    ];
    api.automationHistory.mockResolvedValue(locations.map((_, index) => ({ ...done, id: "run" + index })));
    api.locateAutomationRun.mockImplementation(async (_id: string, runId: string) => locations[Number(runId.slice(3))]);
    render(<AutomationHistory {...props} />);
    const taskLink = await find("任务审查");
    const rows = screen.getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("部分变更无法核实");
    expect(rows[1]).toHaveTextContent("本轮无文件变更");
    expect(rows[2]).toHaveTextContent("无法核实本轮产物");
    expect(rows[3]).toHaveTextContent("原目标已删除或路径失效");
    expect(screen.getAllByRole("button", { name: "审查本轮" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "查看原轮" })).toHaveLength(3);
    expect(within(rows[5]!).queryByRole("button", { name: "查看原轮" })).toBeNull();
    fireEvent.click(taskLink);
    await waitFor(() => expect(props.onNavigate).toHaveBeenCalledExactlyOnceWith({
      id: "saved", runId: "run5", mode: "review", location: task,
    }));
  });

  it("未开始或仍在运行时不查询原轮，计次依据只取实际启动时间", async () => {
    const statuses = ["reserved", "running", "interrupted", "cancelled", "failed", "unknown"];
    api.automationHistory.mockResolvedValue(statuses.map((status) => ({
      ...done, id: status, status, startedAt: status === "running" || status === "unknown" ? 2 : undefined,
    })));
    render(<AutomationHistory {...props} t={dictionary(automationHistoryEnUS)} trialDisabled />);
    await screen.findByText("Outcome unknown");
    await waitFor(() => expect(api.locateAutomationRun).toHaveBeenCalledExactlyOnceWith("saved", "unknown"));
    expect(screen.getAllByText("Counted")).toHaveLength(2);
    expect(screen.getAllByText("Not counted")).toHaveLength(4);
    expect(screen.getByText("Interrupted before start")).toBeVisible();
    expect(button("Test run")).toBeDisabled();
    fireEvent.click(button("Edit"));
    fireEvent.click(button("Back to automations"));
    expect(props.onEdit).toHaveBeenCalledOnce();
    expect(props.onBack).toHaveBeenCalledOnce();
  });

  it("重试仅重新读取失败项，回执变为不可用后不跳转", async () => {
    api.automationHistory.mockRejectedValueOnce(new Error("private definition"));
    api.locateAutomationRun.mockRejectedValueOnce(new Error("private path")).mockResolvedValueOnce(found)
      .mockResolvedValueOnce({ kind: "unavailable", reason: "target" });
    render(<AutomationHistory {...props} />);
    fireEvent.click(await find("重试"));
    await screen.findByText("无法核实本轮产物");
    expect(screen.queryByText(/private/)).toBeNull();
    fireEvent.click(button("重试"));
    fireEvent.click(await find("查看原轮"));
    await screen.findByText("原目标已删除或路径失效");
    expect(api.automationHistory).toHaveBeenCalledTimes(2);
    expect(props.onNavigate).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "查看原轮" })).toBeNull();
  });

  it("次数已达上限时禁用试运行并提供原因，仍然可以编辑", async () => {
    const t = dictionary({ ...automationHistoryZhCN, ...automationZhCN });
    render(<AutomationHistory {...props} t={t} item={{ ...props.item, maxRuns: 40 }} trialDisabled />);
    await find("查看原轮");
    const trial = button("试运行");
    expect(trial).toBeDisabled();
    expect(trial).toHaveAttribute("title", t("automation.list.limitAdvice"));
    expect(button("编辑")).toBeEnabled();
  });

  it("同定义刷新实际运行状态，不让更旧汇总、已离开的定位响应覆盖当前页面", async () => {
    let history!: (rows: AutomationRunView[]) => void;
    let locate!: (where: AutomationRunLocation) => void;
    api.automationHistory.mockReturnValueOnce(new Promise((resolve) => { history = resolve; }));
    const view = render(<AutomationHistory {...props} />);
    view.rerender(<AutomationHistory {...props} item={{ ...props.item, latestRun: done }} />);
    const link = await find("查看原轮");
    await act(async () => history([]));
    api.locateAutomationRun.mockReturnValueOnce(new Promise((resolve) => { locate = resolve; }));
    fireEvent.click(link);
    api.automationHistory.mockResolvedValue([]);
    view.rerender(<AutomationHistory {...props} item={{ ...props.item, id: "other" }} />);
    await screen.findByText("还没有运行记录");
    await act(async () => locate(found));
    expect(props.onNavigate).not.toHaveBeenCalled();
    expect(screen.queryByText("Before")).toBeNull();
  });

  it("一百项历史只对进入可见区的记录定位一次", async () => {
    let show!: (element: Element) => void;
    const disconnect = vi.fn();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
        show = (target) => cb([{ target, isIntersecting: true }]);
      }
      observe() {}
      unobserve() {}
      disconnect = disconnect;
    });
    api.automationHistory.mockResolvedValue(Array.from({ length: 100 }, (_, i) => ({ ...done, id: "r" + i })));
    const view = render(<AutomationHistory {...props} />);
    const rows = await screen.findAllByRole("listitem");
    expect(rows).toHaveLength(100);
    expect(api.locateAutomationRun).not.toHaveBeenCalled();
    await act(async () => { show(rows[80]!); show(rows[80]!); });
    expect(api.locateAutomationRun).toHaveBeenCalledExactlyOnceWith("saved", "r80");
    view.unmount();
    expect(disconnect).toHaveBeenCalled();
  });
});
