// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatMessage, InnocenceCodeApi } from "../../../shared/ipc";
import { AuxChatView } from "./AuxChatView";
import { PermissionRequestLifecycle } from "../state/permissionRequestLifecycle";

// B5-4 辅助对话滚动意图等价验收：AuxChatView 用同步等价实现（直接 scrollTop
// 赋值，无 scrollTo/回底钮）。验证上滚轮/键盘/触摸释放后新内容不拉回、切会话
// 恢复跟随、嵌套滚动区不释放。jsdom 无布局：滚动尺寸用 defineProperty 模拟。

const history: ChatMessage[] = Array.from({ length: 40 }, (_, i) => ({
  id: "id-" + i, role: i % 2 ? "assistant" : "user", createdAt: 1,
  parts: [{ type: "text", text: "Row " + i }],
}));

const bridge = {
  listMessages: vi.fn(), listPendingQuestions: vi.fn(), queryContextUsage: vi.fn(),
  chatPendingPermissions: vi.fn(), sendMessage: vi.fn(), stopMessage: vi.fn(),
  respondChatPermission: vi.fn(), resendMessage: vi.fn(),
  onChatDelta: vi.fn(), onChatThinking: vi.fn(), onChatTool: vi.fn(), onChatDone: vi.fn(),
  onChatError: vi.fn(), onChatContextUsage: vi.fn(), onChatPermission: vi.fn(),
  onChatQuestion: vi.fn(), onChatQuestionSettled: vi.fn(), onChatPermissionSettled: vi.fn(),
  listAgentModes: vi.fn(), onAgentModesChanged: vi.fn(), onPluginsChanged: vi.fn(),
};
let owner: PermissionRequestLifecycle;
let emitDelta!: (e: { sessionId: string; messageId: string; delta: string }) => void;

beforeEach(() => {
  vi.clearAllMocks();
  owner = new PermissionRequestLifecycle();
  bridge.listMessages.mockResolvedValue(history);
  bridge.listPendingQuestions.mockResolvedValue([]);
  bridge.queryContextUsage.mockResolvedValue(null);
  bridge.chatPendingPermissions.mockResolvedValue([]);
  bridge.sendMessage.mockResolvedValue({ messageId: "m1" });
  bridge.resendMessage.mockResolvedValue({ messageId: "m2" });
  for (const key of ["onChatDelta", "onChatThinking", "onChatTool", "onChatDone", "onChatError",
    "onChatContextUsage", "onChatPermission", "onChatQuestion", "onChatQuestionSettled", "onChatPermissionSettled"] as const) {
    bridge[key].mockReturnValue(() => {});
  }
  bridge.onChatDelta.mockImplementation((fn: typeof emitDelta) => { emitDelta = fn; return () => {}; });
  bridge.listAgentModes.mockResolvedValue([]);
  bridge.onAgentModesChanged.mockReturnValue(() => {});
  bridge.onPluginsChanged.mockReturnValue(() => {});
  window.innocencecode = bridge as unknown as InnocenceCodeApi;
});
afterEach(() => {
  cleanup();
  delete (window as { innocencecode?: unknown }).innocencecode;
  owner.dispose();
});

function aux(sessionId = "aux-1") {
  return <AuxChatView t={key => key} sessionId={sessionId} permissionLifecycle={owner}
    settings={null} onPatchSettings={() => {}} onError={() => {}} />;
}

/** 辅助对话滚动容器：aux-chat 下第一个 overflow-y-auto 区。 */
async function viewport() {
  await waitFor(() => expect(screen.getByText("Row 0")).toBeTruthy());
  const el = screen.getByTestId("aux-chat").querySelector(".overflow-y-auto") as HTMLElement;
  Object.defineProperties(el, {
    scrollHeight: { value: 1700, configurable: true },
    clientHeight: { value: 500, configurable: true },
  });
  el.scrollTop = 1200;
  fireEvent.scroll(el);
  return el;
}

it("上滚轮释放跟随后，新流式增量不把辅助时间线拉回底部", async () => {
  const view = render(aux());
  const el = await viewport();
  fireEvent.wheel(el, { deltaY: -400 });
  el.scrollTop = 400;
  fireEvent.scroll(el);
  // 流式增量到达：pinnedRef 已释放，scrollTop 不应被重置到底。
  act(() => emitDelta({ sessionId: "aux-1", messageId: "id-1", delta: " more" }));
  await waitFor(() => expect(screen.getByText(/Row 1 more/)).toBeTruthy());
  expect(el.scrollTop).toBe(400);
  // 切到另一会话恢复跟随：scrollTop 重置到 scrollHeight。
  view.rerender(aux("aux-2"));
  await waitFor(() => expect(el.scrollTop).toBe(1700));
});

it.each(["PageUp", "Home", "ArrowUp"])("键盘 %s 上滚释放辅助时间线跟随", async key => {
  render(aux());
  const el = await viewport();
  fireEvent.keyDown(el, { key });
  el.scrollTop = 300;
  fireEvent.scroll(el);
  act(() => emitDelta({ sessionId: "aux-1", messageId: "id-1", delta: " x" }));
  await waitFor(() => expect(screen.getByText(/Row 1 x/)).toBeTruthy());
  expect(el.scrollTop).toBe(300);
});

it("触摸下滑释放辅助时间线跟随", async () => {
  render(aux());
  const el = await viewport();
  fireEvent.touchStart(el, { touches: [{ clientY: 100 }] });
  fireEvent.touchMove(el, { changedTouches: [{ clientY: 300 }] });
  el.scrollTop = 350;
  fireEvent.scroll(el);
  act(() => emitDelta({ sessionId: "aux-1", messageId: "id-1", delta: " y" }));
  await waitFor(() => expect(screen.getByText(/Row 1 y/)).toBeTruthy());
  expect(el.scrollTop).toBe(350);
});

it("嵌套滚动区仍可上滚时，内部滚轮不释放辅助时间线跟随", async () => {
  render(aux());
  const el = await viewport();
  const nested = document.createElement("pre");
  nested.style.overflowY = "auto";
  const span = document.createElement("span");
  span.textContent = "nested";
  nested.appendChild(span);
  el.firstElementChild!.appendChild(nested);
  Object.defineProperties(nested, {
    scrollHeight: { value: 800, configurable: true },
    clientHeight: { value: 240, configurable: true },
    scrollTop: { value: 400, configurable: true },
  });
  // 内层仍可上滚：不释放外层跟随，增量仍贴底。
  fireEvent.wheel(span, { deltaY: -120 });
  act(() => emitDelta({ sessionId: "aux-1", messageId: "id-1", delta: " z" }));
  await waitFor(() => expect(screen.getByText(/Row 1 z/)).toBeTruthy());
  expect(el.scrollTop).toBe(1700);
  // 内层到顶（scrollTop 0）：外层释放。
  Object.defineProperty(nested, "scrollTop", { value: 0, configurable: true });
  fireEvent.wheel(span, { deltaY: -120 });
  el.scrollTop = 400;
  fireEvent.scroll(el);
  act(() => emitDelta({ sessionId: "aux-1", messageId: "id-3", delta: " w" }));
  await waitFor(() => expect(screen.getByText(/Row 3 w/)).toBeTruthy());
  expect(el.scrollTop).toBe(400);
});