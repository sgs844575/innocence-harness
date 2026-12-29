// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ChatMessage } from "../../../../shared/ipc";
import { MessageItem } from "../MessageItem";
import { GeneralPanel } from "../settings/GeneralPanel";
import { DEFAULT_SETTINGS, mergeSettings } from "@innocenceharness/harness-electron";
import { streamDisplayFromSettings } from "./toolGrouping";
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

it("开启后显示一行摘要，展开工具行与文件差异，并保留文件变更卡口径说明", () => {
  const onOpenFile = vi.fn();
  const stream = streamDisplayFromSettings({ ...DEFAULT_SETTINGS, aggregateResponse: true });
  const { container, rerender } = render(<MessageItem t={summaryT} message={message} stream={stream} onOpenFile={onOpenFile} />);
  const toggle = screen.getByRole("button", { name: /已编辑 1 个文件，运行了 1 条命令/ });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(screen.getByText("Progress").closest(".acc-panel")).toHaveAttribute("data-open", "false");
  expect(screen.getByText("Progress").closest(".acc-panel")).toHaveAttribute("inert");
  expect(screen.getByText("Conclusion").closest(".acc-panel")).toBeNull();
  expect(screen.getByText("chat.summary.counts")).toBeTruthy();

  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(document.getElementById(toggle.getAttribute("aria-controls")!)).toHaveAttribute("data-open", "true");
  expect(within(document.getElementById(toggle.getAttribute("aria-controls")!)!).getAllByText("npm test").length).toBeGreaterThan(0);

  const card = screen.getByRole("region", { name: "chat.summary.changes" });
  const file = card.querySelector("details")!;
  fireEvent.click(file.querySelector("summary")!);
  fireEvent.click(within(file).getByRole("button", { name: "tool.preview" }));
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
