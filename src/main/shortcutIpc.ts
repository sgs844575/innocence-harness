import { ipcMain, Menu, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { ShortcutChannels, type ShortcutKeys } from "../shared/shortcuts";
import { buildAppMenu } from "./menu";
import { shortcutSettings } from "./shortcutSettings";

export function registerShortcutIpc(owner: () => BrowserWindow | undefined): void {
  async function invoke(event: IpcMainInvokeEvent, action: (valid: () => boolean) => Promise<ShortcutKeys>) {
    const { sender, senderFrame } = event;
    const win = owner();
    const valid = () => !!win && win === owner() && !win.isDestroyed() && win.webContents === sender &&
      !sender.isDestroyed() && !!senderFrame && senderFrame === sender.mainFrame;
    if (!win || !valid()) throw new Error("Invalid message source");
    let keys: ShortcutKeys;
    try {
      keys = await action(valid);
    } catch { throw new Error("Shortcut settings unavailable"); }
    if (!valid()) throw new Error("Invalid message source");
    // 系统菜单随窗口重开和键位保存刷新。写入已完成，不把菜单刷新失败误报为保存失败。
    if (process.platform === "darwin") {
      try { Menu.setApplicationMenu(buildAppMenu(win)); } catch { /* 下次读取时重建。 */ }
    }
    return keys;
  }
  ipcMain.handle(ShortcutChannels.getShortcuts, (event) => invoke(event, () => shortcutSettings.getShortcuts()));
  ipcMain.handle(ShortcutChannels.saveShortcuts, (event, value) => invoke(event, (valid) => shortcutSettings.saveShortcuts(value, valid)));
}
