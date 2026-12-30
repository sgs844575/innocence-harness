// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../../../shared/ipc";
import { MessageItem } from "../MessageItem";
import { GeneralPanel } from "../settings/GeneralPanel";
import { DEFAULT_SETTINGS, mergeSettings } from "@innocenceharness/harness-electron";
import { streamDisplayFromSettings } from "./toolGrouping";
import { buildToolRows } from "./toolRows";
import { createT } from "../../lib/i18n";

afterEach(cleanup);
const t = (key: string) => key;
const summaryT = (key: string) => key === "turn.summary" ? "已编辑 {files} 个文件，运行了 {commands} 条命令" : key;
const message: ChatMessage = {
  id: "summary", role: "assistant", createdAt: 1,
  completion: { finishReason: "stop", aborted: false },
  parts: [
    { type: "text", text: "Progress" },
    { type: "toolCall", id: "edit", toolName: "Edit", args: { file_path: "src/a.ts", old_string: "old", new_string: "new" } },
    { type: "toolResult", toolCallId: "edit", content: "done", isError: false },
    { type: "toolCall", id: "bash", toolName: "Bash", args: { command: "npm test" } },
    { type: "toolResult", toolCallId: "bash", content: "passed", isError: false },
    { type: "text", text: "Conclusion" },
  ],
};

it("开启后显示一行摘要，展开工具行与文件差异，并保留文件变更卡口径说明", async () => {
  const onOpenFile = vi.fn();
  const stream = streamDisplayFromSettings({ ...DEFAULT_SETTINGS, aggregateResponse: true });
  const { container, rerender } = render(<MessageItem t={summaryT} message={message} stream={stream} onOpenFile={onOpenFile} />);
  const toggle = screen.getByRole("button", { name: /已编辑 1 个文件，运行了 1 条命令/ });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("Progress")).toBeNull();
  expect(document.getElementById(toggle.getAttribute("aria-controls")!)).toHaveAttribute("inert");
  expect(screen.getByText("Conclusion").closest(".acc-panel")).toBeNull();
  expect(screen.getByText("chat.summary.counts")).toBeTruthy();

  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(document.getElementById(toggle.getAttribute("aria-controls")!)).toHaveAttribute("data-open", "true");
  expect(within(document.getElementById(toggle.getAttribute("aria-controls")!)!).getAllByText("npm test").length).toBeGreaterThan(0);

  const card = screen.getByRole("region", { name: "chat.summary.changes" });
  const file = card.querySelector("details")!;
  expect(within(file).queryByTestId("tool-row")).toBeNull();
  fireEvent.click(file.querySelector("summary")!);
  fireEvent.click(await within(file).findByRole("button", { name: "tool.preview" }));
  expect(within(file).getByText("old")).toBeTruthy();
  expect(within(file).getByText("new")).toBeTruthy();
  // File controls retain the original tool invocation and diff payload.
  fireEvent.click(within(file).getByRole("button", { name: "tool.openFile" }));
  expect(onOpenFile).toHaveBeenCalledWith(expect.objectContaining({ id: "edit", filePath: "src/a.ts", diff: { removed: "old", added: "new" } }));
  expect(container.querySelectorAll("details")).toHaveLength(1);

  rerender(<MessageItem t={summaryT} message={message} stream={{ ...stream, aggregateResponse: false }} />);
  expect(screen.queryByRole("button", { name: /已编辑 1 个文件/ })).toBeNull();
  expect(screen.queryByRole("region", { name: "chat.summary.changes" })).toBeNull();
  expect(screen.getByText("Progress").closest(".acc-panel")).toBeNull();
});

it("整轮和单文件定位不改变原摘要的展开行为，关闭摘要和中断时仍可查看", () => {
  const onReviewTurn = vi.fn();
  const props = { t: createT("zh-CN"), reviewNumber: 3, onReviewTurn, message };
  const stream = streamDisplayFromSettings({ ...DEFAULT_SETTINGS, aggregateResponse: true });
  const { rerender } = render(<MessageItem {...props} stream={stream} />);
  const open = screen.getByRole("button", { name: "第 3 轮 · 审查本轮" });
  const file = screen.getByRole("button", { name: "审查本轮 · src/a.ts" });
  fireEvent.click(open);
  fireEvent.click(file);
  expect(onReviewTurn.mock.calls).toEqual([[message.id, open], [message.id, file, "src/a.ts"]]);
  expect(document.querySelector("details")).not.toHaveAttribute("open");
  rerender(<MessageItem {...props} />);
  expect(screen.getAllByText("审查本轮")).toHaveLength(1);
  rerender(<MessageItem {...props} stream={stream} continuable />);
  expect(screen.getAllByText("审查本轮")).toHaveLength(1);
  rerender(<MessageItem {...props} message={{ ...message, streaming: true }} />);
  expect(screen.queryByText("审查本轮")).toBeNull();
});

it("工具失败时摘要默认展开，错误过程不会被收起", () => {
  const failed: ChatMessage = {
    ...message,
    parts: message.parts.map((part) => part.type === "toolResult" && part.toolCallId === "edit" ? { ...part, isError: true } : part),
  };
  const stream = streamDisplayFromSettings({ ...DEFAULT_SETTINGS, aggregateResponse: true });
  render(<MessageItem t={summaryT} message={failed} stream={stream} />);
  expect(screen.getByRole("button", { name: /已编辑 0 个文件/ })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("Progress").closest(".acc-panel")).toHaveAttribute("data-open", "true");
});

it("defaults off, persists normalized settings and exposes a settings toggle", () => {
  expect(mergeSettings({}).aggregateResponse).toBe(false);
  expect(mergeSettings({ aggregateResponse: "true" }).aggregateResponse).toBe(false);
  const settings = mergeSettings({ aggregateResponse: true });
  expect(streamDisplayFromSettings(settings).aggregateResponse).toBe(true);
  expect(mergeSettings(JSON.parse(JSON.stringify(settings))).aggregateResponse).toBe(true);
  const onPatchSettings = vi.fn();
  render(<GeneralPanel t={t} settings={DEFAULT_SETTINGS} appInfo={null} onPatchSettings={onPatchSettings} />);
  fireEvent.click(screen.getByRole("switch", { name: "settings.general.aggregateResponse" }));
  expect(onPatchSettings).toHaveBeenCalledWith({ aggregateResponse: true });
});

it("相同参数的回执乱序返回并命中第二条，打开整轮过程、所属分组和原回执", () => {
  const stream = streamDisplayFromSettings({ ...DEFAULT_SETTINGS, showThinking: false, aggregateResponse: true });
  const completed: ChatMessage = { ...message, parts: [
    { type: "thinking", text: "first" },
    { type: "toolCall", id: "one", invocationId: "r1", toolName: "Bash", args: { command: "pwd" } },
    { type: "thinking", text: "hidden" },
    { type: "toolCall", id: "one", invocationId: "r2", toolName: "Bash", args: { command: "pwd" } },
    { type: "toolResult", toolCallId: "one", invocationId: "r2", content: "second TARGET", isError: false },
    { type: "text", text: "Conclusion" },
    { type: "toolResult", toolCallId: "one", invocationId: "r1", content: "first TARGET", isError: false },
  ] };
  const target = { rowKey: buildToolRows(completed.parts)[1]!.rowKey!, sequence: 1, query: "tarGet" };
  const renderItem = (messageId: string) => <MessageItem t={summaryT} message={completed} stream={stream}
    toolTarget={{ ...target, messageId }} />;
  const view = render(renderItem("wrong"));
  const toggle = screen.getByRole("button", { name: /运行了 2 条命令/ });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByTestId("tool-group")).toBeNull();
  expect(screen.getByText("Conclusion").closest(".acc-panel")).toBeNull();
  view.rerender(renderItem(completed.id));
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByTestId("tool-group-toggle")).toHaveAttribute("aria-expanded", "true");
  const targetResult = screen.getByTestId("tool-row-result");
  expect(targetResult).toHaveFocus();
  expect(targetResult).toHaveTextContent("second TARGET");
  expect(targetResult.querySelector("mark")).toHaveTextContent("TARGET");
  expect(screen.getByText("Conclusion").closest(".acc-panel")).toBeNull();
  fireEvent.click(toggle);
  expect(screen.queryByTestId("tool-group")).toBeNull();
});

it("取消标记单独可达，不进入成功的文件变更统计，错误文字不作取消证据", () => {
  const stream = streamDisplayFromSettings({ ...DEFAULT_SETTINGS, aggregateResponse: true });
  const cancelled: ChatMessage = { ...message, parts: [
    { type: "toolCall", id: "w", toolName: "Write", args: { path: "sample.ts", content: "next" } },
    { type: "toolResult", toolCallId: "w", content: "stopped", isError: true, outcome: "aborted" },
    { type: "toolCall", id: "e", toolName: "Edit", args: { path: "other.ts" } },
    { type: "toolResult", toolCallId: "e", content: "cancelled", isError: true },
    { type: "text", text: "Conclusion" },
  ] };
  render(<MessageItem t={summaryT} message={cancelled} stream={stream} />);
  expect(screen.getByRole("button", { name: /已编辑 0 个文件/ })).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByTestId("tool-group-failed")).toBeTruthy();
  fireEvent.click(screen.getByTestId("tool-group-cancelled"));
  expect(screen.getByTestId("tool-row-result")).toHaveTextContent("stopped");
  expect(screen.queryByRole("region", { name: "chat.summary.changes" })).toBeNull();
});

it.each([true, false])("流中手动展开的调用与焦点在结论到达时保留，收起后可从整轮直达异常，失败 %s", failed => {
  const stream = streamDisplayFromSettings({ ...DEFAULT_SETTINGS, aggregateResponse: true });
  const parts: ChatMessage["parts"] = [
    { type: "toolCall", id: "a", toolName: "Bash", args: { command: "pwd" } },
    { type: "toolCall", id: "b", toolName: "Bash", args: { command: "pwd" } },
    { type: "toolResult", toolCallId: "a", content: "ok", isError: false },
  ];
  const live = { ...message, completion: undefined, streaming: true, parts };
  const view = render(<MessageItem t={summaryT} message={live} stream={stream} />);
  fireEvent.click(screen.getByTestId("tool-group-toggle"));
  const first = screen.getAllByTestId("tool-row-toggle")[0]!;
  first.focus();
  fireEvent.click(first);
  const completed: ChatMessage = { ...message, parts: [...parts,
    { type: "toolResult", toolCallId: "b", content: "second", isError: failed },
    { type: "text", text: "Conclusion" }] };
  view.rerender(<MessageItem t={summaryT} message={completed} stream={stream} />);
  expect(first).toHaveFocus();
  expect(screen.getByTestId("tool-row-result")).toHaveTextContent("ok");
  const outer = screen.getByRole("button", { name: /运行了 2 条命令/ });
  expect(outer).toHaveAttribute("aria-expanded", "true");
  fireEvent.click(outer);
  expect(screen.queryByTestId("tool-group")).toBeNull();
  expect(screen.getByText("Conclusion")).toBeVisible();
  if (!failed) return;
  fireEvent.click(screen.getByTestId("turn-failed"));
  expect(outer).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByTestId("tool-row-result")).toHaveFocus();
  expect(screen.getByTestId("tool-row-result")).toHaveTextContent("second");
});

it.each(["aborted", "error", "no-conclusion", "continuable"] as const)(
  "未形成整轮摘要的收尾也保留已经展开的行与焦点 %s", reason => {
    const stream = streamDisplayFromSettings({ ...DEFAULT_SETTINGS, aggregateResponse: true });
    const parts: ChatMessage["parts"] = [
      { type: "toolCall", id: "a", toolName: "Bash", args: { command: "pwd" } },
      { type: "toolCall", id: "b", toolName: "Bash", args: { command: "pwd" } },
      { type: "toolResult", toolCallId: "a", content: "first", isError: false },
      { type: "toolResult", toolCallId: "b", content: "second", isError: false },
    ];
    const ui = (value: ChatMessage, continuable = false) =>
      <MessageItem t={summaryT} message={value} stream={stream} continuable={continuable} />;
    const view = render(ui({ ...message, parts, streaming: true, completion: undefined }));
    fireEvent.click(screen.getByTestId("tool-group-toggle"));
    const first = screen.getAllByTestId("tool-row-toggle")[0]!;
    first.focus();
    fireEvent.click(first);
    const completion: ChatMessage["completion"] = reason === "continuable" ? undefined
      : { finishReason: reason === "error" ? "error" : "stop", aborted: reason === "aborted" };
    const final: ChatMessage = { ...message, completion, parts: reason === "no-conclusion" ? parts
      : [...parts, { type: "text", text: "Finished" }] };
    view.rerender(ui(final, reason === "continuable"));
    expect(screen.queryByRole("button", { name: /运行了 2 条命令/ })).toBeNull();
    expect(first).toHaveFocus();
    expect(screen.getByTestId("tool-row-result")).toHaveTextContent("first");
  },
);
