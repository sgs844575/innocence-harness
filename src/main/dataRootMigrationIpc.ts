import { dialog, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { IPC } from "../shared/ipc";
import type { DataRootResult } from "../shared/dataRootMigration";
import { createDataRootMigration } from "./dataRootMigration";

type Transition = (commit: (beforeCopy: () => void) => Promise<DataRootResult>) => Promise<{ ok: boolean; error?: string }>;

/** 只接受当前主文档的系统选择器结果。确认票据在进入迁移队列前消费，不能重放。 */
export function registerDataRootMigrationIpc(
  owner: () => BrowserWindow | undefined, busy: () => boolean, transition: Transition,
) {
  const migration = createDataRootMigration();
  let selected: { parent: string; frame: IpcMainInvokeEvent["senderFrame"]; token?: string } | undefined;
  let revision = 0;
  let locked = false;
  const current = (event: IpcMainInvokeEvent) => event.sender === owner()?.webContents && !event.sender.isDestroyed() &&
    !!event.senderFrame && event.senderFrame === event.sender.mainFrame;
  const cancel = () => {
    ++revision;
    selected = undefined;
    migration.cancel();
  };
  ipcMain.handle(IPC.appCancelDataRoot, (event) => {
    if (current(event) && !locked) cancel();
  });
  ipcMain.handle(IPC.appPickDirectory, async (event) => {
    const win = owner();
    if (!win || !current(event) || locked) return null;
    cancel();
    const id = ++revision;
    const picked = await dialog.showOpenDialog(win, { properties: ["openDirectory", "createDirectory"] });
    const parent = picked.filePaths[0];
    if (picked.canceled || !parent || !current(event) || id !== revision) return null;
    selected = { parent, frame: event.senderFrame };
    return parent;
  });
  const valid = (event: IpcMainInvokeEvent, parent: string) => current(event) && !!selected &&
    selected.frame === event.senderFrame && selected.parent === parent;
  ipcMain.handle(IPC.appPreviewDataRoot, async (event, parent) => {
    if (locked || !valid(event, parent)) throw new Error("Folder unavailable");
    const id = ++revision;
    selected!.token = undefined;
    const preview = await migration.preview(parent).catch(() => { throw new Error("Folder unavailable"); });
    if (!valid(event, parent) || id !== revision) throw new Error("Folder unavailable");
    if (preview.ok) {
      if (busy()) return { ok: false, error: "busy", current: preview.current, target: preview.target };
      selected!.token = preview.token;
    }
    return preview;
  });
  ipcMain.handle(IPC.appSetDataRoot, async (event, parent, token): Promise<DataRootResult> => {
    if (locked || !valid(event, parent) || !token || token !== selected?.token) return { ok: false, error: "changed" };
    selected!.token = undefined;
    if (busy()) return { ok: false, error: "busy" };
    locked = true;
    let result: DataRootResult | undefined;
    try {
      await transition(async (beforeCopy) => {
        // 进入迁移后，预算与待发队列本身已锁定。此处只复核发起窗口。
        if (!current(event)) return { ok: false, error: "changed" };
        result = await migration.confirm(parent, token, () => {
          if (!current(event)) throw new Error("Migration unavailable");
          beforeCopy();
          event.sender.send(IPC.appCopyingDataRoot, token);
        });
        return result;
      });
      return result ?? { ok: false, error: "busy" };
    } catch {
      return result ?? { ok: false, error: "unclear" };
    } finally { locked = result?.ok === true; }
  });
}
