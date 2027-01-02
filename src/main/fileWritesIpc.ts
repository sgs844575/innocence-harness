import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { FileWriteChannels as channels } from "../shared/fileWrites";
import type { FileWriteHost } from "./fileWritesHost";

export function registerFileWriteIpc(
  owner: () => WebContents | undefined,
  host: () => Pick<FileWriteHost, "snapshot" | "locate">,
) {
  function checked({ sender, senderFrame }: IpcMainInvokeEvent) {
    if (!sender || !senderFrame || owner() !== sender || sender.isDestroyed() || senderFrame !== sender.mainFrame)
      throw new Error("Invalid message source");
    return host();
  }
  ipcMain.handle(channels.fileWrites, (event) => checked(event).snapshot());
  ipcMain.handle(channels.locateFileWrite, (event, sessionId: unknown, invocationId: unknown) => {
    const service = checked(event);
    if (typeof sessionId !== "string" || typeof invocationId !== "string") return null;
    return service.locate(sessionId, invocationId);
  });
}
