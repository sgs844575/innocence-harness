// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import type { ChatMessage, SessionCostEstimate } from "../../../shared/ipc";
import { ChatView } from "./ChatView";

// B5-4 滚动意图边界独立验收（补充 ChatView.performance.test.tsx 未覆盖的键位、
// 触摸、九段 seek、发送/编辑重发回贴底、自动化定位释放）。jsdom 无布局：
// scrollTo/scrollIntoView 打桩记录调用，滚动尺寸用 defineProperty 模拟。

const t = (key: string) => key;
const nothing = () => {};
function bubble(id: string, text: string, role: "assistant" | "user" = "assistant", streaming = false): ChatMessage {
  return { role, id, streaming, parts: [{ type: "text", text }], createdAt: 1 };
}
const history = Array.from({ length: 60 }, (_, i) => bubble("id-" + i, "Row " + i, i % 2 ? "assistant" : "user"));
const emptyCost = { status: "unavailable", totalTurns: 0, pricedTurns: 0, turns: [] } as unknown as SessionCostEstimate;

function view(messages: ChatMessage[], extra: Partial<ComponentProps<typeof ChatView>> = {}) {
  return <ChatView t={t} sessionId="session" messages={messages} settings={null} cost={emptyCost} streaming={false}
    permission={null} question={null} onPatchSettings={nothing} onSend={nothing}
    onEditResend={nothing} onStop={nothing} onPermissionRespond={nothing} onQuestionRespond={nothing}
    activity={{ todos: { done: 0, total: 0 }, runs: { running: 0, finished: 0, failed: 0, finishedThisTurn: false } }}
    runsDetail={{ running: [], finished: [] }} turnStartedAt={1} onOpenDockTab={nothing} {...extra} />;
}

const scrollTo = vi.fn();
let resize: () => void;
beforeEach(() => {
  Element.prototype.scrollTo = scrollTo;
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private fn: () => void) {}
    observe(el: Element) { if (el.matches('[data-testid="chat-timeline"]')) resize = this.fn; }
    disconnect() {}
    unobserve() {}
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

/** 把时间线滚动容器设为可滚动并停在底部（贴底），返回容器。 */
function pinnedViewport() {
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
const backToBottom = () => screen.queryByRole("button", { name: "chat.backToBottom" });

it.each(["PageUp", "Home", "ArrowUp"])("键盘 %s 上滚释放跟随，同帧尺寸回调不拉回", key => {
  render(view(history));
  const viewport = pinnedViewport();
  act(() => {
    fireEvent.keyDown(viewport, { key });
    resize();
  });
  expect(scrollTo).not.toHaveBeenCalled();
  expect(backToBottom()).toBeTruthy();
});

it.each(["PageDown", "End", "ArrowDown"])("贴底时键盘 %s 保持跟随", key => {
  render(view(history));
  const viewport = pinnedViewport();
  act(() => {
    fireEvent.keyDown(viewport, { key });
    resize();
  });
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1700 }));
  expect(backToBottom()).toBeNull();
});

it("聚焦输入框时方向键与翻页不释放时间线跟随", () => {
  render(view(history));
  pinnedViewport();
  const field = screen.getByRole("textbox");
  field.focus();
  act(() => {
    fireEvent.keyDown(field, { key: "PageUp" });
    fireEvent.keyDown(field, { key: "ArrowUp" });
    resize();
  });
  expect(backToBottom()).toBeNull();
});

it("触摸下滑（手指下移=内容上滚）释放跟随，上滑不释放", () => {
  render(view(history));
  const viewport = pinnedViewport();
  act(() => {
    fireEvent.touchStart(viewport, { touches: [{ clientY: 100 }] });
    fireEvent.touchMove(viewport, { changedTouches: [{ clientY: 260 }] });
    resize();
  });
  expect(scrollTo).not.toHaveBeenCalled();
  expect(backToBottom()).toBeTruthy();
  // 回到底部恢复跟随后，反向触摸（手指上移）不释放。
  fireEvent.click(backToBottom()!);
  viewport.scrollTop = 1200;
  fireEvent.scroll(viewport);
  scrollTo.mockClear();
  act(() => {
    fireEvent.touchStart(viewport, { touches: [{ clientY: 260 }] });
    fireEvent.touchMove(viewport, { changedTouches: [{ clientY: 100 }] });
    resize();
  });
  expect(backToBottom()).toBeNull();
});

it("九段刻度 seek 到中段释放跟随并按比例滚动，seek 到底恢复跟随", () => {
  render(view(history));
  pinnedViewport();
  const dashes = screen.getAllByRole("button", { name: /^跳转到/ });
  expect(dashes).toHaveLength(9);
  // 第 5 段（index 4）= 50%。range = 1700 - 500 = 1200 → top 600。
  fireEvent.click(dashes[4]!);
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 600, behavior: "smooth" }));
  expect(backToBottom()).toBeTruthy();
  scrollTo.mockClear();
  // 最后一段 = 100% → follow 回底。
  fireEvent.click(dashes[8]!);
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1700 }));
  expect(backToBottom()).toBeNull();
});

it("发送与编辑重发都立即回贴底（即便此前上滚释放）", () => {
  const onSend = vi.fn();
  const onEditResend = vi.fn();
  const messages = [...history, bubble("u-last", "editable", "user")];
  render(view(messages, { onSend, onEditResend }));
  const viewport = pinnedViewport();
  // 先上滚释放。
  fireEvent.wheel(viewport, { deltaY: -400 });
  viewport.scrollTop = 400;
  fireEvent.scroll(viewport);
  expect(backToBottom()).toBeTruthy();
  scrollTo.mockClear();
  // 编辑重发：点编辑钮 → 改文本 → Enter。
  fireEvent.click(screen.getByRole("button", { name: "chat.edit" }));
  const area = screen.getByRole("textbox", { name: "chat.edit" });
  fireEvent.change(area, { target: { value: "resend text" } });
  fireEvent.keyDown(area, { key: "Enter" });
  expect(onEditResend).toHaveBeenCalledOnce();
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1700 }));
  expect(backToBottom()).toBeNull();
});

it("自动化定位到非底部消息后释放跟随，发送新消息恢复贴底", () => {
  const onSend = vi.fn();
  const origin = {
    anchor: { id: "check", runId: "run", mode: "chat", location: { kind: "turn", sessionId: "session", messageId: "id-1", turn: 1, partial: false, fileCount: 0, changes: "empty" } },
    focus: true, backRef: { current: null }, back: vi.fn(), openTask: vi.fn(),
    target: { kind: "turn", sessionId: "session", messageId: "id-1", turn: 1, partial: false, fileCount: 0, changes: "empty" },
  } as unknown as ComponentProps<typeof ChatView>["automationOrigin"];
  const messages = history;
  const r = render(view(messages, { sessionId: "session", onSend }));
  const viewport = pinnedViewport();
  // 定位到一个靠前的消息：scrollIntoView 打桩后按真实距离判定，模拟停在非底部。
  viewport.scrollTop = 100;
  r.rerender(view(messages, { sessionId: "session", onSend, automationOrigin: origin }));
  expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
  expect(backToBottom()).toBeTruthy();
  scrollTo.mockClear();
  // 通过输入卡发送新消息：handleSend → follow("auto") 立即回贴底。
  const composer = screen.getByPlaceholderText("chat.placeholder.followUp");
  fireEvent.change(composer, { target: { value: "new message" } });
  fireEvent.keyDown(composer, { key: "Enter" });
  expect(onSend).toHaveBeenCalledOnce();
  expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 1700 }));
  expect(backToBottom()).toBeNull();
});