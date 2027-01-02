// Native menu templates, localized through src/main/locales. The custom title
// bar renders File/Edit/View/Help as plain text and asks the main process to
// pop up the matching native submenu at the button's position — same content,
// no native menu bar.
import {
  app,
  BrowserWindow,
  Menu,
  dialog,
  type MenuItemConstructorOptions,
} from "electron";
import { broadcastTheme, getTheme, setTheme } from "./theme";
import { deferAutomationClose } from "./automationClose";
import { IPC, type MenuId, type ThemeMode } from "../shared/ipc";
import { shortcutLabel } from "../shared/shortcuts";
import { shortcutSettings } from "./shortcutSettings";
import zhCN from "./locales/zh-CN.json";
import enUS from "./locales/en-US.json";

type Dict = Record<string, string>;

function loadDict(): Dict {
  return app.getLocale().toLowerCase().startsWith("zh") ? zhCN : enUS;
}

function themeSubmenu(win: BrowserWindow, t: Dict): MenuItemConstructorOptions[] {
  const item = (label: string, value: ThemeMode): MenuItemConstructorOptions => ({
    label,
    type: "radio",
    checked: getTheme().mode === value,
    click: () => {
      setTheme(value);
      broadcastTheme(win);
    },
  });
  return [item(t["menu.theme.system"], "system"), item(t["menu.theme.dark"], "dark"), item(t["menu.theme.light"], "light")];
}

function fileMenu(win: BrowserWindow, t: Dict): MenuItemConstructorOptions[] {
  const isMac = process.platform === "darwin";
  const binding = shortcutLabel(shortcutSettings.current().newTask, isMac);
  return [
    {
      // 只显示组合，按键由页面统一分发。原生加速键会抢在终端和录入框之前触发。
      label: t["menu.file.newSession"] + "    " + binding,
      click: () => { if (!win.isDestroyed()) win.webContents.send(IPC.uiNewSession); },
    },
    { type: "separator" },
    isMac ? { role: "close", label: t["menu.file.closeWindow"] } : { role: "quit" },
  ];
}

function editMenu(t: Dict): MenuItemConstructorOptions[] {
  return [
    { role: "undo", label: t["menu.edit.undo"] },
    { role: "redo", label: t["menu.edit.redo"] },
    { type: "separator" },
    { role: "cut", label: t["menu.edit.cut"] },
    { role: "copy", label: t["menu.edit.copy"] },
    { role: "paste", label: t["menu.edit.paste"] },
    { role: "selectAll", label: t["menu.edit.selectAll"] },
  ];
}

function viewMenu(win: BrowserWindow, t: Dict): MenuItemConstructorOptions[] {
  function reload(force: boolean) {
    // 应用菜单可以比最初的窗口活得更久，确认只属于此刻的活动窗口。
    const current = BrowserWindow.getFocusedWindow() ?? win;
    if (current.isDestroyed()) return;
    const run = () => force ? current.webContents.reloadIgnoringCache() : current.webContents.reload();
    if (!deferAutomationClose(current, force ? "forceReload" : "reload", run)) run();
  }
  return [
    { label: t["menu.view.reload"], accelerator: "CmdOrCtrl+R", click: () => reload(false) },
    { label: t["menu.view.forceReload"], accelerator: "CmdOrCtrl+Shift+R", click: () => reload(true) },
    { role: "toggleDevTools", label: t["menu.view.toggleDevTools"] },
    { type: "separator" },
    { role: "resetZoom", label: t["menu.view.resetZoom"] },
    { role: "zoomIn", label: t["menu.view.zoomIn"] },
    { role: "zoomOut", label: t["menu.view.zoomOut"] },
    { type: "separator" },
    { label: t["menu.theme"], submenu: themeSubmenu(win, t) },
  ];
}

function helpMenu(win: BrowserWindow, t: Dict): MenuItemConstructorOptions[] {
  return [
    {
      label: t["menu.help.about"],
      click: () => {
        void dialog.showMessageBox(win, {
          type: "info",
          title: t["menu.help.about"],
          message: `${t["menu.app.name"]} ${app.getVersion()}`,
          detail: `${t["menu.app.name"]} AI coding assistant desktop client (Electron + Forge + Vite + React).`,
        });
      },
    },
  ];
}

/** Shows a native submenu at the current cursor position — used by the
 * custom title bar's File/Edit/View/Help text buttons. */
export function popupMenu(win: BrowserWindow, id: MenuId): void {
  const t = loadDict();
  const template: Record<MenuId, MenuItemConstructorOptions[]> = {
    file: fileMenu(win, t),
    edit: editMenu(t),
    view: viewMenu(win, t),
    help: helpMenu(win, t),
  };
  Menu.buildFromTemplate(template[id]).popup({ window: win });
}

/** macOS still gets a real application menu (the system requires one for
 * the app-name menu with Quit/Hide); other platforms rely on the custom
 * title bar buttons above, so the native menu bar is not set there. */
export function buildAppMenu(win: BrowserWindow): Menu | null {
  if (process.platform !== "darwin") return null;
  const t = loadDict();
  const template: MenuItemConstructorOptions[] = [
    {
      label: t["menu.app.name"],
      submenu: [
        { role: "about", label: t["menu.help.about"] },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    { label: t["menu.file"], submenu: fileMenu(win, t) },
    { label: t["menu.edit"], submenu: editMenu(t) },
    { label: t["menu.view"], submenu: viewMenu(win, t) },
    { label: t["menu.help"], submenu: helpMenu(win, t) },
  ];
  return Menu.buildFromTemplate(template);
}
