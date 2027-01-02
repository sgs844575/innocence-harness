import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { IPC } from "../shared/ipc";
import { getScannedPageCount, renderScannedPage } from "./attachments";

export function registerScannedPageIpc(owner: () => WebContents | undefined) {
  async function read<T>(event: IpcMainInvokeEvent, fallback: string, work: () => Promise<T>) {
    const { sender, senderFrame } = event;
    const current = () => sender === owner() && !sender.isDestroyed() && !!senderFrame && senderFrame === sender.mainFrame;
    if (!current()) throw new Error("Invalid message source");
    try {
      const result = await work();
      if (current()) return result;
    } catch (error) {
      const reason = error instanceof Error ? error.message : "";
      if (["source-missing", "page-invalid", "page-failed"].includes(reason)) throw new Error(reason);
    }
    throw new Error(fallback);
  }
  ipcMain.handle(IPC.scannedPageCount, (event, source) =>
    read(event, "source-missing", () => getScannedPageCount(source)));
  ipcMain.handle(IPC.scannedPageRender, (event, source, page) =>
    read(event, "page-failed", () => renderScannedPage(source, page)));
}
