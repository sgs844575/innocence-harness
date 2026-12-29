import type { BrowserWindow, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { AutomationIpcChannels } from "../shared/automationIpc";
import { confirmAutomationClose, deferAutomationClose, watchAutomationDraft } from "./automationClose";

function setup() {
  const send = vi.fn();
  const renderer = { mainFrame: {}, send, isDestroyed: () => false, isCrashed: vi.fn(() => false) };
  const owner = renderer as unknown as WebContents;
  const win = { isDestroyed: () => false, webContents: owner, isMinimized: () => true,
    restore: vi.fn(), show: vi.fn(), focus: vi.fn() };
  return { renderer, owner, win: win as unknown as BrowserWindow, send };
}

it("退出前恢复隐藏窗口。确认仅能用于当前草稿、发起窗口和本次动作", () => {
  const { owner, win, send } = setup();
  const quit = vi.fn();
  const close = vi.fn();
  expect(deferAutomationClose(win, "quit", quit)).toBe(false);
  watchAutomationDraft(owner, true);
  expect(deferAutomationClose(win, "quit", quit)).toBe(true);
  expect(win.restore).toHaveBeenCalledOnce();
  expect(win.show).toHaveBeenCalledOnce();
  expect(win.focus).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledWith(AutomationIpcChannels.automationCloseRequested, expect.any(Number));
  const id = send.mock.calls[0][1];
  confirmAutomationClose(setup().owner, id);
  confirmAutomationClose(owner, id + 100);
  expect(quit).not.toHaveBeenCalled();
  expect(deferAutomationClose(win, "close", close)).toBe(true);
  expect(deferAutomationClose(win, "quit", quit)).toBe(true);
  expect(send.mock.calls[2][1]).toBe(id);
  confirmAutomationClose(owner, id);
  confirmAutomationClose(owner, id);
  confirmAutomationClose(owner, send.mock.calls[1][1]);
  expect(quit).toHaveBeenCalledOnce();
  expect(close).not.toHaveBeenCalled();
  expect(deferAutomationClose(win, "quit", quit)).toBe(false);
});

it("草稿撤销、新文档和窗口异常不延缓退出，旧确认作废", () => {
  const { renderer, owner, win, send } = setup();
  const close = vi.fn();
  watchAutomationDraft(owner, true);
  expect(deferAutomationClose(win, "close", close)).toBe(true);
  watchAutomationDraft(owner, false);
  expect(deferAutomationClose(win, "close", close)).toBe(false);
  watchAutomationDraft(owner, true);
  confirmAutomationClose(owner, send.mock.calls[0][1]);
  expect(deferAutomationClose(win, "close", close)).toBe(true);
  renderer.mainFrame = {};
  confirmAutomationClose(owner, send.mock.calls[1][1]);
  expect(deferAutomationClose(win, "close", close)).toBe(false);
  watchAutomationDraft(owner, true);
  renderer.isCrashed.mockReturnValue(true);
  expect(deferAutomationClose(win, "quit", close)).toBe(false);
  expect(close).not.toHaveBeenCalled();
});
