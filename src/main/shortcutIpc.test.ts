import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BrowserWindow, MenuItemConstructorOptions } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../shared/ipc";
import { ShortcutChannels, defaultKeys } from "../shared/shortcuts";
import { initAppDataRoot } from "./appDataRoot";
import { popupMenu } from "./menu";
import { registerShortcutIpc } from "./shortcutIpc";

type Handler = (...args: unknown[]) => Promise<unknown>;
const host = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(),
  menus: [] as MenuItemConstructorOptions[][],
  apply: vi.fn(),
}));
vi.mock("electron", () => ({
  app: { getLocale: () => "zh-CN" },
  ipcMain: { handle: (channel: string, action: Handler) => host.handlers.set(channel, action) },
  Menu: {
    buildFromTemplate: (template: MenuItemConstructorOptions[]) => {
      host.menus.push(template);
      return { popup() {} };
    },
    setApplicationMenu: host.apply,
  },
}));
vi.mock("./theme", () => ({ getTheme: () => ({ mode: "system" }) }));

const custom = { ...defaultKeys, newTask: "Mod+Alt+N" };
let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "shortcut-ipc-"));
  initAppDataRoot(root);
  host.menus.length = 0;
});
afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

function setup() {
  const sender = { isDestroyed: () => false, mainFrame: {}, send: vi.fn() };
  const event = { sender, senderFrame: sender.mainFrame };
  const win = { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow;
  registerShortcutIpc(() => win);
  const load = host.handlers.get(ShortcutChannels.getShortcuts)!;
  const save = host.handlers.get(ShortcutChannels.saveShortcuts)!;
  return { win, sender, event, load, save };
}

describe("键位设置和菜单", () => {
  it("只允许在当前主窗口的主框架读写，失败原因不含路径、组合或传入内容", async () => {
    const { event, load, save } = setup();
    for (const wrong of [{ ...event, sender: {} }, { ...event, senderFrame: {} }, { ...event, senderFrame: null }]) {
      await expect(save(wrong, custom)).rejects.toThrow("Invalid message source");
      await expect(load(wrong)).rejects.toThrow("Invalid message source");
    }
    await expect(save(event, { ...defaultKeys, newTask: "private" })).rejects.toThrow(/^Shortcut settings unavailable$/);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("原子发布前窗口刷新时，旧框架不能再写入键位", async () => {
    const { event, sender, save } = setup();
    const open = fs.open;
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const file = await open(...args);
      sender.mainFrame = {};
      return file;
    });
    await expect(save(event, custom)).rejects.toThrow(/^Shortcut settings unavailable$/);
    expect(await fs.readdir(root)).toEqual([]);
  });

  it("文件菜单仅显示已保存的绑定，单击仍由原命令通道处理一次", async () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    const { win, event, sender, save, load } = setup();
    expect(await load(event)).toEqual(defaultKeys);
    popupMenu(win, "file");
    expect(host.menus.at(-1)?.[0]?.label).toContain("Ctrl+N");
    expect(await save(event, custom)).toEqual(custom);
    popupMenu(win, "file");
    const command = host.menus.at(-1)![0]!;
    expect(command.accelerator).toBeUndefined();
    expect(command.label).toContain("Ctrl+Alt+N");
    command.click!(null!, win, null!);
    expect(sender.send).toHaveBeenCalledExactlyOnceWith(IPC.uiNewSession);
    expect(host.apply).not.toHaveBeenCalled();
  });

  it("系统菜单重新装载后立即展示当前平台的组合且不拦截录入和终端按键", async () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
    const { event, save, load } = setup();
    await load(event);
    await save(event, custom);
    expect(host.apply).toHaveBeenCalledTimes(2);
    const sub = host.menus.at(-1)![1]!.submenu as MenuItemConstructorOptions[];
    expect(sub[0]?.label).toContain("Command+Option+N");
    expect(sub[0]?.accelerator).toBeUndefined();
    vi.spyOn(fs, "rename").mockRejectedValueOnce(new Error("private details"));
    await expect(save(event, defaultKeys)).rejects.toThrow(/^Shortcut settings unavailable$/);
    expect(host.apply).toHaveBeenCalledTimes(2);
    expect(await load(event)).toEqual(custom);
  });
});
