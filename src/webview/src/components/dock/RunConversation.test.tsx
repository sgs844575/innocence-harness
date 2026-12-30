// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createT } from "../../lib/i18n";
import type { SubagentRun, SubagentRunEntry, SubagentRunTool } from "../../state/subagentRuns";
import { useDockFiles } from "../../state/useDockFiles";
import { RightDock, type DockTabInstance } from "../RightDock";
import { RunConversation } from "./RunConversation";
import { runTimeline } from "./runTimeline";

afterEach(cleanup);
const t = createT("zh-CN");
const stream = {
  showThinking: false, showTodos: false, grouping: { explore: true, changes: true, terminal: true, repeated: true },
};
const run = (entries: SubagentRunEntry[]): SubagentRun => ({
  childId: "child", parentSessionId: "owner", description: "", text: "", status: "running", startedAt: 1, entries,
});
const call = (invocationId: string, name = "Bash"): SubagentRunEntry => ({
  kind: "tool", tool: { phase: "call", at: 1, name, invocationId, args: { path: "same.md", command: "ls" } },
});
const result = (invocationId: string, overrides: Partial<SubagentRunTool> = {}): SubagentRunEntry => ({
  kind: "tool", tool: { phase: "result", at: 2, name: "Bash", invocationId, result: "done", ...overrides },
});
const props = { t, stream, onBack: vi.fn() };

it("子运行应用显示开关，空白和隐藏思考不打断，隐藏待办、首个思考和无提示续跑仍分隔", () => {
  render(<RunConversation {...props} run={run([
    call("a"), { kind: "thinking", text: " " }, { kind: "thinking", text: "First" }, call("b"),
    { kind: "text", text: " " }, { kind: "thinking", text: "Hidden" }, call("c"),
    call("todo", "TodoWrite"), call("d"), { kind: "prompt", text: "" }, call("a"), call("b"),
  ])} />);
  const timeline = within(screen.getByTestId("subagent-timeline"));
  expect(screen.getAllByTitle(t("chat.thinking.label"))).toHaveLength(1);
  expect(timeline.queryByText("Hidden")).toBeNull();
  expect(timeline.queryByText(t("tool.verb.todo"))).toBeNull();
  expect(timeline.getAllByTestId("tool-row")).toHaveLength(2);
  const groups = timeline.getAllByTestId("tool-group-toggle");
  expect(groups).toHaveLength(2);
  expect(groups[0]).toHaveAccessibleName("终端命令，共 2 次操作");
  fireEvent.click(groups[1]!);
  expect(groups[0]).toHaveAttribute("aria-expanded", "false");
  expect(groups[1]).toHaveAttribute("aria-expanded", "true");
});

it("后发先到、流中追加与跨正文回执不改变已展开原行，独立运行同号调用不复用开合", () => {
  const entries = [call("a"), call("b")];
  const view = render(<RunConversation {...props} run={run(entries)} />);
  const group = screen.getByTestId("tool-group-toggle");
  fireEvent.click(group);
  const second = screen.getAllByTestId("tool-row-toggle")[1]!;
  fireEvent.click(second);
  second.focus();
  const batch: SubagentRunEntry[] = [
    ...entries, result("b", { result: "second" }), call("c"), { kind: "text", text: "Between" },
    result("a", { result: "first", isError: true }), result("c", { outcome: "aborted", isError: true }),
  ];
  view.rerender(<RunConversation {...props} run={run(batch)} />);
  expect(second).toHaveFocus();
  expect(group).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByTestId("tool-row-result")).toHaveTextContent("second");
  expect(screen.getAllByTestId("tool-row").map(row => row.dataset.invocationId)).toEqual(["a", "b", "c"]);
  expect(screen.getByTestId("tool-group-failed")).toHaveTextContent("1 失败");
  expect(screen.getByTestId("tool-group-cancelled")).toHaveTextContent("1 已取消");
  fireEvent.click(screen.getByTestId("tool-group-failed"));
  expect(document.activeElement).toHaveTextContent("first");
  view.rerender(<RunConversation {...props} run={{ ...run(batch), childId: "other" }} />);
  expect(screen.getByTestId("tool-group-toggle")).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByTestId("tool-row-result")).toBeNull();
});

it("同路径实况预审和审批入口定位到正确读取，文件按钮只传原行", () => {
  const onOpenFile = vi.fn();
  const entries = [
    call("a", "Read"), call("b", "Read"),
    result("b", { name: "Read", precheck: { decision: "ask", fallback: "undecided" }, permissionSource: "allowOnce" }),
    result("a", { name: "Read" }),
  ];
  render(<RunConversation {...props} run={run(entries)} onOpenFile={onOpenFile} />);
  fireEvent.click(screen.getByTestId("tool-group-approval"));
  const approval = screen.getByTestId("tool-row-approval");
  expect(approval).toHaveFocus();
  expect(approval.closest("[data-invocation-id]")).toHaveAttribute("data-invocation-id", "b");
  expect(approval).toContainElement(screen.getByTestId("permission-precheck"));
  expect(approval).toContainElement(screen.getByTestId("permission-receipt"));
  expect(onOpenFile).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByTestId("tool-row-file")[1]!);
  expect(onOpenFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ invocationId: "b", filePath: "same.md" }));
});

it("定位仅展开指定提示内的同号命中，后续流式更新不把读者拉回底部", () => {
  const first = [call("a"), call("b"), result("a"), result("b", { result: "match old" })];
  const current = run([...first, { kind: "prompt", text: "Continue" }, call("a"), call("b"), result("b", { result: "match new" })]);
  const rowKey = runTimeline(current, stream).rows[3]!.rowKey!;
  const target = { rowKey, sequence: 1, query: "match" };
  const view = render(<RunConversation {...props} run={current} target={target} />);
  const groups = screen.getAllByTestId("tool-group-toggle");
  expect(groups[0]).toHaveAttribute("aria-expanded", "false");
  expect(groups[1]).toHaveAttribute("aria-expanded", "true");
  const receipt = screen.getByTestId("tool-row-result");
  expect(receipt).toHaveFocus();
  expect(receipt.closest("[data-row-key]")).toHaveAttribute("data-row-key", rowKey);
  expect(receipt.querySelector("mark")).toHaveTextContent("match");
  expect(receipt).toHaveTextContent("match new");
  const scroll = screen.getByTestId("subagent-timeline").parentElement!;
  Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 2000 });
  scroll.scrollTop = 125;
  view.rerender(<RunConversation {...props} run={{ ...current, text: "More" }} target={target} />);
  expect(scroll.scrollTop).toBe(125);
  view.rerender(<RunConversation {...props} run={{ ...current, parentSessionId: "other" }} target={target} />);
  expect(screen.queryByTestId("tool-row-result")).toBeNull();
});

it("右栏文件返回定位同路径的原按钮，隐藏时的流式更新不重置展开组和滚动位置", async () => {
  const entries = [call("a", "Read"), call("b", "Read"),
    result("b", { name: "Read", result: "second file" }), result("a", { name: "Read", result: "first file" })];
  const none = () => null;
  function Dock({ current }: { current: SubagentRun }) {
    const [tabs, setTabs] = useState<DockTabInstance[]>([{ kind: "subagents", id: "subagents", createdAt: 1 }]);
    const [activeTabId, setActive] = useState<string | null>("subagents");
    const files = useDockFiles(setTabs, setActive, none, { sessionId: "owner", open: true, tabs, activeTabId });
    return <RightDock tabs={tabs} t={t} activeTabId={activeTabId} runs={[current]} selectedChildId="child"
      onActivateTab={setActive} onCloseTab={none} onNewTab={none} stream={stream}
      onReturnToTool={files.returnToTool} subagentBehindFile={files.behindFile} onOpenFile={files.openDockFile}
      renderAuxTab={none} renderReviewTab={none} renderBrowserTab={none} renderTerminalTab={none} />;
  }
  const view = render(<Dock current={run(entries)} />);
  const group = screen.getByTestId("tool-group-toggle");
  fireEvent.click(group);
  const scroll = screen.getByTestId("subagent-timeline").parentElement!;
  Object.defineProperty(scroll, "scrollHeight", { configurable: true, value: 2000 });
  scroll.scrollTop = 84;
  const file = screen.getAllByTestId("tool-row-file")[1]!;
  file.scrollIntoView = vi.fn();
  file.focus();
  fireEvent.click(file);
  const back = screen.getByTestId("tool-return");
  expect(back).toHaveFocus();
  expect(file.closest("[inert]")).toBeTruthy();
  view.rerender(<Dock current={run([...entries, call("c", "Read")])} />);
  fireEvent.click(back);
  await waitFor(() => expect(file).toHaveFocus());
  expect(file.scrollIntoView).toHaveBeenCalled();
  expect(file.closest("[data-invocation-id]")).toHaveAttribute("data-invocation-id", "b");
  expect(file.closest("[inert]")).toBeNull();
  expect(group).toHaveAttribute("aria-expanded", "true");
  expect(scroll.scrollTop).toBe(84);
});
