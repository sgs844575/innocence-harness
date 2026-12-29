import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { IPC } from "../shared/ipc";
import type { TurnRestoreHost } from "./turnRestoreHost";

/** 仅主窗口顶层文档可访问轮次。重载、进程退出或窗口销毁立即撤销该文档的申请。 */
export function registerTurnReviewIpc(
  getOwner: () => WebContents | undefined,
  host: () => Pick<TurnRestoreHost, "discard" | "command" | "query">,
) {
  const tracked = new WeakSet<WebContents>();
  function senderId(event: IpcMainInvokeEvent): number {
    const sender = event.sender;
    if (sender !== getOwner() || sender.isDestroyed() || !event.senderFrame || event.senderFrame !== sender.mainFrame) {
      throw new Error("Invalid review sender");
    }
    const id = sender.id;
    if (!tracked.has(sender)) {
      tracked.add(sender);
      const discard = () => host().discard(id);
      sender.on("did-start-navigation", discard);
      sender.on("render-process-gone", discard);
      sender.once("destroyed", () => {
        sender.off("did-start-navigation", discard);
        sender.off("render-process-gone", discard);
        tracked.delete(sender);
        discard();
      });
    }
    return id;
  }
  ipcMain.handle(IPC.turnReview, (event, query) => {
    senderId(event);
    return host().query(query);
  });
  ipcMain.handle(IPC.turnReviewCommand, (event, command) => {
    const owner = senderId(event);
    return host().command(owner, command);
  });
}
