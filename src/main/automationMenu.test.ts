import type { BrowserWindow, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { confirmAutomationClose, watchAutomationDraft } from "./automationClose";
import { popupMenu } from "./menu";

type Command = { accelerator?: string; click(): void };
const state = vi.hoisted(() => ({ commands: [] as Command[], win: null as BrowserWindow | null }));
vi.mock("electron", () => ({
  app: { getLocale: () => "zh-CN" },
  BrowserWindow: { getFocusedWindow: () => state.win },
  Menu: { buildFromTemplate(commands: Command[]) { state.commands = commands; return { popup() {} }; } },
}));
vi.mock("./theme", () => ({ getTheme: () => ({ mode: "system" }) }));

it.each([false, true])("原生菜单重载前确认当前窗口草稿，忽略缓存为 %s", (force) => {
  const send = vi.fn();
  const contents = {
    mainFrame: {}, send, isDestroyed: () => false, isCrashed: () => false,
    reload: vi.fn(), reloadIgnoringCache: vi.fn(),
  } as unknown as WebContents;
  state.win = {
    isDestroyed: () => false, isMinimized: () => false, focus: vi.fn(), show: vi.fn(), webContents: contents,
  } as unknown as BrowserWindow;
  const initial = { isDestroyed: () => true } as BrowserWindow;
  popupMenu(initial, "view");
  const command = state.commands.find((item) => item.accelerator === (force ? "CmdOrCtrl+Shift+R" : "CmdOrCtrl+R"))!;
  watchAutomationDraft(contents, true);
  command.click();
  expect(contents.reload).not.toHaveBeenCalled();
  expect(contents.reloadIgnoringCache).not.toHaveBeenCalled();
  confirmAutomationClose(contents, send.mock.calls[0][1]);
  const chosen = force ? contents.reloadIgnoringCache : contents.reload;
  expect(chosen).toHaveBeenCalledOnce();
  command.click();
  expect(chosen).toHaveBeenCalledTimes(2);
});
