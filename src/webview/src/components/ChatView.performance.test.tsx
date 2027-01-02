// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import type { ChatMessage, SessionCostEstimate } from "../../../shared/ipc";
import { ChatView } from "./ChatView";
import type { MessageItem } from "./MessageItem";

type Item = ComponentProps<typeof MessageItem>;
const record = vi.hoisted(() => vi.fn<(props: Item) => void>());
vi.mock("./MessageItem", async importOriginal => {
  const original = await importOriginal<typeof import("./MessageItem")>();
  return { ...original, MessageItem: (props: Item) => {
    record(props);
    return <original.MessageItem {...props} />;
  } };
});
vi.mock("./Composer", () => ({
  Composer: ({ onSend }: ComponentProps<typeof import("./Composer").Composer>) =>
    <button onClick={() => onSend("submit", [])}>send</button>,
}));
vi.mock("./chat/MarkdownView", () => ({ MarkdownView: ({ source }: { source: string }) => <p>{source}</p> }));

const t = (key: string) => key;
const nothing = () => {};
function bubble(id: string, text: string, role: "assistant" | "user" = "assistant", streaming = false): ChatMessage {
  return { role, id, streaming, parts: [{ type: "text", text }], createdAt: 11111 };
}
function toolMessage(): ChatMessage {
  return {
    ...bubble("tools", ""),
    parts: [
      { type: "toolCall", id: "call-1", toolName: "Bash", args: { command: "first" } },
      { type: "toolResult", toolCallId: "call-1", content: "first error\n".repeat(20), isError: true },
      { type: "toolCall", id: "call-2", toolName: "Bash", args: { command: "second" } },
      { type: "toolResult", toolCallId: "call-2", content: "second error\n".repeat(20), isError: true },
    ],
  };
}
const history = Array.from({ length: 80 }, (_, i) => bubble("id-" + i, "Row " + i, i % 2 ? "assistant" : "user"));
const emptyCost = { status: "unavailable", totalTurns: 0, pricedTurns: 0, turns: [] } as unknown as SessionCostEstimate;

function testView(messages: ChatMessage[], extra: Partial<ComponentProps<typeof ChatView>> = {}) {
  return <ChatView t={t} sessionId="session" messages={messages} settings={null} cost={emptyCost} streaming
    permission={null} question={null} onPatchSettings={nothing} onSend={nothing}
    onEditResend={() => {}} onForkMessage={() => {}} onReviewTurn={() => {}} onOpenSubagent={() => {}}
    onOpenFile={() => {}} onEditCost={() => {}} onStop={nothing} onPermissionRespond={nothing}
    onQuestionRespond={nothing} activity={{ todos: { done: 0, total: 0 },
      runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false } }}
    runsDetail={{ running: [], finished: [] }} turnStartedAt={1} onOpenDockTab={nothing} {...extra} />;
}

const scrollTo = vi.fn();
let resize: () => void;
beforeEach(() => {
  Element.prototype.scrollTo = scrollTo;
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private fn: (entries: { target: Element }[]) => void) {}
    observe(el: Element) {
      if (el.matches('[data-testid="chat-timeline"]')) resize = () => this.fn([{ target: el }]);
    }
    disconnect() {}
    unobserve() {}
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("连续增量与无关刷新只渲染变化的助手行，保留旧消息的费用和最新点击回调", () => {
  const first = vi.fn(), latest = vi.fn();
  const view = render(testView([...history, bubble("current", "start", "assistant", true)], { onReviewTurn: first }));
  const old = screen.getByText("Row 1");
  expect(record).toHaveBeenCalledTimes(history.length + 1);
  record.mockClear();
  for (let i = 0; i < 8; ++i) {
    view.rerender(testView([...history, bubble("current", "text " + i, "assistant", true)], { onReviewTurn: latest }));
  }
  expect(record.mock.calls.map(([p]) => p.message.id)).toEqual(Array(8).fill("current"));
  expect(old.isConnected).toBe(true);
  expect(within(screen.getByTestId("chat-timeline")).getAllByText("cost.usageUnavailable", {
    selector: '[data-testid^="turn-cost-amount-"]',
  })).toHaveLength(40);
  const button = screen.getAllByText("turnReview.open")[0]!;
  fireEvent.click(button);
  expect(first).not.toHaveBeenCalled();
  expect(latest).toHaveBeenCalledWith("id-1", button);
});

it("非末条同编号被替换、显示设置及撤销权限都会刷新，跨会话不能复用旧状态", () => {
  const view = render(testView(history));
  const old = screen.getByText("Row 1");
  const revised = [...history];
  revised[1] = bubble("id-1", "Replacement");
  record.mockClear();
  view.rerender(testView(revised));
  expect(record.mock.calls.map(([p]) => p.message.id)).toEqual(["id-1"]);
  expect(screen.getByText("Replacement")).toBe(old);
  view.rerender(testView(revised, { onReviewTurn: undefined, onForkMessage: undefined }));
  expect(screen.queryByText("turnReview.open")).toBeNull();
  view.rerender(testView(revised, { sessionId: "other" }));
  expect(old.isConnected).toBe(false);
  expect(screen.getByText("Replacement")).toBeVisible();
});

function position() {
  const viewport = screen.getByTestId("chat-timeline").parentElement!;
  Object.defineProperties(viewport, {
    scrollHeight: { value: 1700, configurable: true },
    clientHeight: { value: 500, configurable: true },
  });
  viewport.scrollTop = 1200;
  viewport.dispatchEvent(new Event("scroll"));
  scrollTo.mockClear();
  return viewport;
}

it("用户向上滚动时同帧的尺寸回调与后续输出不得拉回底部，恢复跟随仍能响应尺寸变化", () => {
  const view = render(testView(history));
  const viewport = position();
  act(() => {
    viewport.scrollTop = 390;
    fireEvent.scroll(viewport);
    resize();
  });
  expect(scrollTo).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "chat.backToBottom" })).toBeTruthy();
  record.mockClear();
  fireEvent.scroll(viewport, { target: { scrollTop: 260 } });
  expect(record).not.toHaveBeenCalled();
  view.rerender(testView([...history, bubble("next", "next", "assistant", true)]));
  expect(scrollTo).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "chat.backToBottom" }));
  expect(scrollTo).toHaveBeenCalled();
  viewport.scrollTop = 1190;
  fireEvent.scroll(viewport);
  Object.defineProperty(viewport, "scrollHeight", { value: 2000, configurable: true });
  scrollTo.mockClear();
  act(() => resize());
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 2000 }));
});

it("升高或缩短的真实滚动位置与滚轮意图优先于自动回底，切到新会话恢复跟随", () => {
  const view = render(testView(history));
  const viewport = position();
  act(() => {
    fireEvent.wheel(viewport, { deltaY: -810 });
    viewport.scrollTop = 390;
    resize();
  });
  expect(scrollTo).not.toHaveBeenCalled();
  fireEvent.scroll(viewport);
  view.rerender(testView(history, { sessionId: "another" }));
  expect(scrollTo).toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "chat.backToBottom" })).toBeNull();
});

it("空格下翻保持跟随，Shift+空格上翻在同帧尺寸回调前释放", () => {
  render(testView(history));
  const viewport = position();
  act(() => {
    fireEvent.keyDown(viewport, { key: " " });
    resize();
  });
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1700 }));
  expect(screen.queryByRole("button", { name: "chat.backToBottom" })).toBeNull();

  viewport.scrollTop = 1200;
  viewport.dispatchEvent(new Event("scroll"));
  scrollTo.mockClear();
  act(() => {
    fireEvent.keyDown(viewport, { key: " ", shiftKey: true });
    resize();
  });
  expect(scrollTo).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "chat.backToBottom" })).toBeTruthy();
});

it.each(["button", "a", "summary"])("聚焦原生 %s 时空格保留激活行为，方向键仍滚动时间线", tag => {
  render(testView(history));
  const viewport = position();
  const control = document.createElement(tag);
  if (tag === "a") control.setAttribute("href", "#target");
  control.tabIndex = 0;
  viewport.firstElementChild!.appendChild(control);
  control.focus();
  act(() => {
    fireEvent.keyDown(control, { key: " " });
    resize();
  });
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1700 }));
  expect(screen.queryByRole("button", { name: "chat.backToBottom" })).toBeNull();
  fireEvent.keyDown(control, { key: "ArrowUp" });
  expect(screen.getByRole("button", { name: "chat.backToBottom" })).toBeTruthy();
});

it("聚焦工具行按钮按空格不释放跟随", () => {
  render(testView([toolMessage()]));
  position();
  const toggle = screen.getAllByTestId("tool-group-toggle")[0]!;
  toggle.focus();
  act(() => {
    fireEvent.keyDown(toggle, { key: " " });
    resize();
  });
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1700 }));
  expect(screen.queryByRole("button", { name: "chat.backToBottom" })).toBeNull();
});

it("嵌套滚动区仍可向上滚动时，内部滚轮不释放时间线跟随", () => {
  render(testView(history));
  const viewport = position();
  const nested = document.createElement("pre");
  nested.className = "max-h-60 overflow-auto";
  const text = document.createElement("span");
  text.textContent = "nested";
  nested.appendChild(text);
  viewport.firstElementChild!.appendChild(nested);
  nested.style.overflowY = "auto";
  Object.defineProperties(nested, {
    scrollHeight: { value: 800, configurable: true },
    clientHeight: { value: 240, configurable: true },
    scrollTop: { value: 400, configurable: true },
  });
  act(() => {
    fireEvent.wheel(text, { deltaY: -120 });
    resize();
  });
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1700 }));
  expect(screen.queryByRole("button", { name: "chat.backToBottom" })).toBeNull();
  Object.defineProperty(nested, "scrollTop", { value: 0, configurable: true });
  fireEvent.wheel(text, { deltaY: -120 });
  expect(screen.getByRole("button", { name: "chat.backToBottom" })).toBeTruthy();
});
