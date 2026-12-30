// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  HookHistoryApi, HookHistoryRow, HookHistorySession, HookHistorySnapshot,
} from "../../../../../shared/hookHistoryIpc";
import { createT } from "../../../lib/i18n";
import { HooksPanel, type HooksApi } from "../HooksPanel";

afterEach(cleanup);

const current = { sessionId: "studio-7F2A", title: "Release", project: "studio", createdAt: 2 };
const other = { ...current, sessionId: "notes-7F2A", project: "notes", createdAt: 4 };
const row: HookHistoryRow = {
  id: "1", event: "preToolCall", status: "blocked", source: "project", startedAt: 1500, durationMs: 120,
  feedback: "pending", tool: "Edit", exitCode: 23, executable: "policy", routeId: "r", clearToken: "finish-1",
  hiddenArgs: true, output: { text: "Step [hidden]", hidden: true, truncated: true },
};
const active: HookHistoryRow = {
  id: "2", event: "turnEnd", status: "run", source: "plugin", plugin: "Analyze", startedAt: 2500, feedback: "none",
};
const finished = { ...active, status: "ok" as const, clearToken: "finish-2", feedback: "pending" as const };

function snapshot(revision = 1, rows = [active, row], selected: HookHistorySession | null = current): HookHistorySnapshot {
  return { revision, rows, selected, sessions: [current, other], expired: false };
}

function bridge() {
  const order: string[] = [];
  let changed!: (revision: number) => void;
  const off = vi.fn();
  const api = {
    readHookHistory: vi.fn<HookHistoryApi["readHookHistory"]>().mockImplementation(async () => {
      order.push("read"); return snapshot();
    }),
    clearHookHistory: vi.fn<HookHistoryApi["clearHookHistory"]>().mockResolvedValue(snapshot(2, [active])),
    onHookHistoryChanged: vi.fn<HookHistoryApi["onHookHistoryChanged"]>(callback => {
      order.push("listen"); changed = callback; return off;
    }),
  };
  const config: HooksApi = {
    hookSettingsList: vi.fn(async () => ({ installed: [
      { valid: true, index: 0, command: "check --private-param", event: "sessionStart" },
    ], plugins: [] })),
    subagentWorkspaces: vi.fn(async () => [{ name: "Project", root: "/project" }]),
    hookSettingsCreate: vi.fn(), hookSettingsRemove: vi.fn(),
  };
  const page = (id: string | null = current.sessionId, lang = "en-US") =>
    <HooksPanel api={config} hookHistoryApi={api} hookSessionId={id} t={createT(lang)} />;
  return { api, config, off, order, page, change: (revision: number) => act(async () => changed(revision)) };
}

const control = (id: string) => screen.getByTestId("hook-" + id);
const click = (id: string) => fireEvent.click(control(id));
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const key = (key: string) => fireEvent.keyDown(document.activeElement!, { key });

it("保留配置查询和范围，键盘切换后才订阅并读取，首次明确传会话编号", async () => {
  const s = bridge();
  const view = render(s.page());
  await screen.findByText("check --private-param");
  expect(s.order).toEqual([]);
  fireEvent.click(button("Hook scope"));
  fireEvent.click(await screen.findByRole("button", { name: "Project" }));
  await waitFor(() => expect(s.config.hookSettingsList).toHaveBeenCalledWith("/project"));
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "check" } });
  control("config-tab").focus();
  key("ArrowRight");
  await screen.findByText("Tool blocked");
  expect(control("history-tab")).toHaveFocus();
  expect(s.order).toEqual(["listen", "read"]);
  expect(s.api.readHookHistory).toHaveBeenCalledWith(current.sessionId);
  expect(document.body).not.toHaveTextContent("--private-param");
  expect(control("history-picker")).toHaveTextContent("studio");
  key("Home");
  expect(control("config-tab")).toHaveFocus();
  expect(screen.getByRole("searchbox")).toHaveValue("check");
  expect(button("Hook scope")).toHaveTextContent("Project");
  expect(s.config.hookSettingsRemove).not.toHaveBeenCalled();
  view.unmount();
  expect(s.off).toHaveBeenCalled();
});

it("反馈回执在原位更新，不展示清除凭证，输出只展示已清理投影", async () => {
  const s = bridge();
  render(s.page(current.sessionId, "zh-CN"));
  click("history-tab");
  await screen.findByText("已阻止工具");
  fireEvent.click(button(/工具调用前/));
  expect(screen.getByText("Step [已隐藏]")).toBeVisible();
  expect(screen.getByText("参数已隐藏")).toBeVisible();
  expect(screen.getByText("已截断至 512 字符")).toBeVisible();
  expect(document.body.innerHTML).not.toContain("finish-1");
  s.api.readHookHistory.mockResolvedValueOnce(snapshot(3, [{ ...row, feedback: "append", turn: 9 }]));
  await s.change(3);
  expect(s.api.readHookHistory).toHaveBeenLastCalledWith({ sessionId: current.sessionId, createdAt: current.createdAt });
  expect(screen.getByText("第 9 轮")).toBeVisible();
  expect(button(/工具调用前/)).toHaveAttribute("aria-expanded", "true");
  s.api.readHookHistory.mockResolvedValueOnce(snapshot(4, [{ ...row, feedback: "append", turn: 9 }]));
  click("history-refresh");
  await screen.findByText("记录已更新");
  expect(button(/工具调用前/)).toHaveAttribute("aria-expanded", "true");
});

it("清除只提交打开确认时的已结束凭证，保留期间新完成的记录", async () => {
  const s = bridge();
  render(s.page());
  click("history-tab");
  await screen.findByText("Tool blocked");
  click("history-clear");
  expect(control("clear-cancel")).toHaveFocus();
  expect(s.api.clearHookHistory).not.toHaveBeenCalled();
  s.api.readHookHistory.mockResolvedValueOnce(snapshot(2, [finished, row]));
  await s.change(2);
  expect(within(screen.getByRole("dialog")).getByText(/One other run just finished/)).toBeVisible();
  s.api.clearHookHistory.mockResolvedValueOnce(snapshot(3, [finished]));
  click("clear-confirm");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(s.api.clearHookHistory).toHaveBeenCalledExactlyOnceWith({
    sessionId: current.sessionId, createdAt: current.createdAt, tokens: [row.clearToken],
  });
  expect(control("history-clear")).toHaveFocus();
  expect(button(/Turn end/)).toBeVisible();
  expect(screen.queryByText("Tool blocked")).toBeNull();
});

it("当前会话无记录时仍可从其他会话切回，读取和清除都用精确身份，同号替代不可标为当前", async () => {
  const s = bridge();
  const replacement = { ...current, createdAt: 42 };
  const here = { sessionId: current.sessionId, createdAt: current.createdAt };
  const there = { sessionId: other.sessionId, createdAt: other.createdAt };
  s.api.readHookHistory.mockResolvedValueOnce(snapshot(1, []))
    .mockResolvedValueOnce(snapshot(1, [row], other))
    .mockResolvedValueOnce(snapshot(2, []))
    .mockResolvedValueOnce({ ...snapshot(3, [], null), expired: true, sessions: [replacement, other] })
    .mockResolvedValueOnce({ ...snapshot(3, [row], replacement), sessions: [replacement, other] });
  s.api.clearHookHistory.mockResolvedValueOnce(snapshot(2, [], other));
  render(s.page());
  click("history-tab");
  await screen.findByText("No runs in this chat");
  const trigger = () => within(control("history-picker")).getByRole("button");
  fireEvent.click(trigger());
  fireEvent.click(await screen.findByRole("button", { name: /notes ·/ }));
  await screen.findByText("Tool blocked");
  expect(s.api.readHookHistory).toHaveBeenLastCalledWith(there, here);
  click("history-clear");
  click("clear-confirm");
  await screen.findByText("No runs in this chat");
  expect(s.api.clearHookHistory).toHaveBeenCalledExactlyOnceWith({ ...there, tokens: ["finish-1"] }, here);
  fireEvent.click(trigger());
  fireEvent.click(await screen.findByRole("button", { name: /studio · .*Current chat/ }));
  await screen.findByText("No runs in this chat");
  expect(s.api.readHookHistory).toHaveBeenLastCalledWith(here);
  await s.change(3);
  await screen.findByText("This chat is unavailable");
  fireEvent.click(trigger());
  const option = await screen.findByRole("button", { name: /studio ·/ });
  expect(option).not.toHaveTextContent("Current chat");
  fireEvent.click(option);
  await screen.findByText("Tool blocked");
  expect(s.api.readHookHistory).toHaveBeenLastCalledWith({ ...here, createdAt: 42 });
  expect(trigger()).not.toHaveTextContent("Current chat");
});

it("无当前会话先显式读取空选择，保留无可用会话和待选提示，读取失败仅重试读取", async () => {
  const s = bridge();
  s.api.readHookHistory.mockResolvedValueOnce({ ...snapshot(1, [], null), sessions: [] })
    .mockRejectedValueOnce(new Error("private rejection"))
    .mockResolvedValueOnce(snapshot(2, [], null));
  render(s.page(null));
  click("history-tab");
  await screen.findByText("No chats to show");
  expect(s.api.readHookHistory).toHaveBeenCalledExactlyOnceWith(null);
  expect(control("history-clear")).toBeDisabled();
  expect(within(control("history-picker")).getByRole("button")).toBeDisabled();
  click("history-refresh");
  await screen.findByRole("alert");
  expect(document.body).not.toHaveTextContent("private rejection");
  fireEvent.click(button("Try again"));
  await screen.findByText("Choose a chat to view its runs");
  expect(control("history-clear")).toBeDisabled();
  expect(s.api.clearHookHistory).not.toHaveBeenCalled();
  expect(s.config.hookSettingsCreate).not.toHaveBeenCalled();
});

it("丢失当前会话时撤销确认，旧回执不得清除其他记录或抢占焦点", async () => {
  const s = bridge();
  const view = render(s.page());
  click("history-tab");
  await screen.findByText("Tool blocked");
  click("history-clear");
  s.api.readHookHistory.mockResolvedValueOnce({ ...snapshot(2, [], null), sessions: [other] });
  view.rerender(s.page(null));
  await screen.findByText("This chat is unavailable");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("Tool blocked")).toBeNull();
  expect(s.api.clearHookHistory).not.toHaveBeenCalled();
  expect(control("history-refresh")).toHaveFocus();
});

it("清除确认等待时锁定并保焦，失败保留清单及原确认范围，重试前仍可撤销", async () => {
  const s = bridge();
  let reject!: (error: Error) => void;
  s.api.clearHookHistory.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  render(s.page());
  click("history-tab");
  await screen.findByText("Tool blocked");
  click("history-clear");
  click("clear-confirm");
  expect(control("clear-dialog")).toHaveFocus();
  const region = within(control("clear-dialog")).getByRole("region");
  region.focus();
  expect(control("clear-dialog")).toHaveFocus();
  key("Tab");
  key("Escape");
  expect(control("clear-cancel")).toBeDisabled();
  expect(control("clear-confirm")).toBeDisabled();
  s.api.readHookHistory.mockResolvedValueOnce(snapshot(2, [finished, row]));
  await s.change(2);
  await act(async () => reject(new Error("private-failure")));
  expect(screen.getByRole("alert")).not.toHaveTextContent("private-failure");
  expect(control("clear-cancel")).toHaveFocus();
  expect(control("history")).toHaveTextContent("Tool blocked");
  s.api.clearHookHistory.mockResolvedValueOnce(snapshot(3, [finished]));
  click("clear-confirm");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(s.api.clearHookHistory).toHaveBeenCalledTimes(2);
  expect(s.api.clearHookHistory.mock.calls[1]).toEqual(s.api.clearHookHistory.mock.calls[0]);
  click("history-clear");
  key("Escape");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(control("history-clear")).toHaveFocus();
  expect(s.api.clearHookHistory).toHaveBeenCalledTimes(2);
});

it("没有可核实的轮号不推断编号，未知字段和会话结束分别说明，保留退出码零", async () => {
  const s = bridge();
  const one: HookHistoryRow = {
    ...active, event: "postToolCall", status: "ok", exitCode: 0, feedback: "toolResult", durationMs: 2000,
    output: { text: "<tag> [hidden]", hidden: true, truncated: false },
  };
  s.api.readHookHistory.mockResolvedValueOnce(snapshot(1, [
    one, { ...one, id: "3", event: "sessionStop", feedback: "noFeed", output: undefined },
  ]));
  render(s.page());
  click("history-tab");
  await screen.findByText("Chat end");
  fireEvent.click(button(/After tool call/));
  fireEvent.click(button(/Chat end/));
  expect(screen.getByText(/The turn number is unconfirmed/)).toBeVisible();
  expect(screen.getByText(/Chat-end output is not sent back/)).toBeVisible();
  expect(screen.getByText("<tag> [hidden]")).toBeVisible();
  expect(control("history").querySelector("tag")).toBeNull();
  expect(screen.getAllByText("0")).toHaveLength(2);
  expect(screen.getAllByText("2 s")).toHaveLength(2);
  expect(control("history")).not.toHaveTextContent(/undefined|Turn \d|\{n\}/);
  expect(control("history-clear")).toBeDisabled();
});

it.each([
  ["en-US", "Run failed", "The command started but did not finish normally.", "Not started", "does not block"],
  ["zh-CN", "执行失败", "命令已启动，但未能正常结束。", "未启动", "不会直接阻止工具调用"],
])("已启动后的进程故障保留时长且不伪造退出码和阻止结论 %s", async (lang, status, hint, skipped, proceed) => {
  const s = bridge();
  s.api.readHookHistory.mockResolvedValueOnce(snapshot(1, [
    { ...row, status: "failed", exitCode: undefined, feedback: "unreported", output: undefined },
  ]));
  render(s.page(current.sessionId, lang));
  click("history-tab");
  await screen.findByText(status);
  fireEvent.click(button(new RegExp(status)));
  const history = control("history");
  expect(history).toHaveTextContent(hint);
  expect(history).toHaveTextContent(proceed);
  expect(history).not.toHaveTextContent(skipped);
  expect(history).toHaveTextContent("120 ms");
  expect(history.querySelector("dl > div:nth-child(2) dd")).toHaveTextContent("—");
});
