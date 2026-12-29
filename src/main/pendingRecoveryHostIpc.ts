import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { IPC } from "../shared/ipc";
import type { createPendingInputHost } from "./pendingInputHost";

/** 历史输入只向主窗口顶层文档开放。导航、销毁或新窗口都不能继续之前的投递。 */
export function registerPendingRecoveryIpc(
  owner: () => WebContents | undefined,
  host: () => Pick<ReturnType<typeof createPendingInputHost>, "list" | "command">,
) {
  const check = (event: IpcMainInvokeEvent) => {
    const sender = event.sender;
    const frame = event.senderFrame;
    const current = () => !!frame && sender === owner() && !sender.isDestroyed() && frame === sender.mainFrame;
    if (!current()) throw new Error("Invalid message source");
    return current;
  };
  ipcMain.handle(IPC.pendingRecoveryList, (event, id) => {
    check(event);
    return host().list(id);
  });
  ipcMain.handle(IPC.pendingRecoveryCommand, async (event, command) => {
    const current = check(event);
    const { sender } = event;
    let valid = true;
    const discard = () => { valid = false; };
    sender.once("did-start-navigation", discard);
    sender.once("render-process-gone", discard);
    try {
      return await host().command(command, () => valid && current());
    } finally {
      sender.off("did-start-navigation", discard);
      sender.off("render-process-gone", discard);
    }
  });
}
