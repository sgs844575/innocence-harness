// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { appendText, type ChatMessage, type MessagePart } from "../../../shared/ipc";
import { MessageItem } from "./MessageItem";

// B5-4「均可用」独立验收：流式输出期间未变化行的重绘不得清除文字选区、
// 不得丢焦点；复制按钮可用；输入法组合输入不误发送。本功能不应引入可见变化。

const stream = { showThinking: true, showTodos: true, grouping: { explore: true, terminal: true, changes: false } };
const t = (key: string) => key;
const call = (id: string): MessagePart => ({ type: "toolCall", id, invocationId: id, toolName: "Read", args: { path: id + ".ts" } });
const receipt = (id: string): MessagePart => ({ type: "toolResult", toolCallId: id, invocationId: id, content: "result " + id, isError: false });
const text = (value: string): MessagePart => ({ type: "text", text: value });
const assistant = (parts: MessagePart[], streaming = true): ChatMessage =>
  ({ id: "assistant", role: "assistant", streaming, parts, createdAt: 1 });

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.getSelection()?.removeAllRanges();
});

/** 在某个正文段的文本节点上建立真实选区，返回选区快照。 */
function selectText(container: HTMLElement, needle: string, from: number, to: number) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let node: Node | null = walker.nextNode();
  let target: Text | null = null;
  while (node) {
    if ((node.textContent ?? "").includes(needle)) { target = node as Text; break; }
    node = walker.nextNode();
  }
  if (!target) throw new Error("text node not found: " + needle);
  const range = document.createRange();
  range.setStart(target, from);
  range.setEnd(target, to);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return { node: target, selection };
}

it("流式增量只重绘尾段，已闭合正文段上的文字选区与锚点保持不变", () => {
  let message = assistant([text("closed paragraph one"), call("a"), receipt("a"), text("tail")]);
  const view = render(<MessageItem t={t} message={message} stream={stream} />);
  const { node, selection } = selectText(view.container, "closed paragraph one", 0, 6);
  expect(selection.toString()).toBe("closed");
  const anchorBefore = selection.anchorNode;
  for (const chunk of ["X", "Y", "Z", " more"]) {
    message = { ...message, parts: appendText(message.parts, chunk) };
    view.rerender(<MessageItem t={t} message={message} stream={stream} />);
  }
  // 静态段文本节点未被替换，选区仍锚定原文。
  expect(selection.anchorNode).toBe(anchorBefore);
  expect(selection.anchorNode).toBe(node);
  expect(selection.toString()).toBe("closed");
  expect(node.isConnected).toBe(true);
});

it("流式期间展开工具行的焦点不随尾段重绘丢失，复制按钮把完整正文写入剪贴板", () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  let message = assistant([call("a"), receipt("a"), text("answer body")], false);
  const view = render(<MessageItem t={t} message={message} stream={stream} />);
  const toggle = screen.getByTestId("tool-row-toggle");
  fireEvent.click(toggle);
  toggle.focus();
  expect(toggle).toHaveFocus();
  // 完成后再次重渲染（费用/回调刷新等无关更新）不应夺走焦点。
  view.rerender(<MessageItem t={t} message={message} stream={stream} onOpenFile={vi.fn()} />);
  expect(toggle).toHaveFocus();
  const copy = screen.getByRole("button", { name: "chat.copy" });
  fireEvent.click(copy);
  expect(writeText).toHaveBeenCalledOnce();
  expect(writeText.mock.calls[0]![0]).toContain("answer body");
});

it("输入法组合期间的 Enter 不触发编辑重发，组合结束后才发送", () => {
  const onEditSend = vi.fn();
  const message: ChatMessage = { id: "u1", role: "user", createdAt: 1, parts: [text("original")] };
  render(<MessageItem t={t} message={message} canEdit onEditSend={onEditSend} />);
  fireEvent.click(screen.getByRole("button", { name: "chat.edit" }));
  const area = screen.getByRole("textbox") as HTMLTextAreaElement;
  fireEvent.change(area, { target: { value: "中文输入" } });
  // 组合中：isComposing=true 的 Enter 属于候选确认，不得提交。
  fireEvent.keyDown(area, { key: "Enter", isComposing: true });
  expect(onEditSend).not.toHaveBeenCalled();
  expect(area).toHaveValue("中文输入");
  // 组合结束后的普通 Enter 才提交。
  fireEvent.keyDown(area, { key: "Enter" });
  expect(onEditSend).toHaveBeenCalledExactlyOnceWith("中文输入");
});