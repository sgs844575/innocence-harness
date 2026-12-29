import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { IPC } from "../shared/ipc";
import type { createPendingInputHost } from "./pendingInputHost";
import type { PendingApprovalService } from "./pendingApprovalService";

/** 历史输入只向主窗口顶层文档开放。导航、销毁或新窗口都不能继续之前的投递。 */
export function registerPendingRecoveryIpc(
  owner: () => WebContents | undefined,
  host: () => Pick<ReturnType<typeof createPendingInputHost>, "list" | "command">,
  approvals?: () => Pick<PendingApprovalService, "list" | "command" | "discard">,
) {
  const check = (event: IpcMainInvokeEvent) => {
    const sender = event.sender;
    const frame = event.senderFrame;
    const current = () => !!frame && sender === owner() && !sender.isDestroyed() && frame === sender.mainFrame;
    if (!current()) throw new Error("Invalid message source");
    return current;
  };
  ipcMain.handle(IPC.pendingRecoveryList, async (event, id) => {
    const current = check(event);
    const rows = await host().list(id);
    const result = approvals ? await approvals().list(id, rows) : rows;
    if (!current()) throw new Error("Invalid message source");
    return result;
  });
  const tracked = new WeakMap<WebContents, { revision: number }>();
  if (approvals) ipcMain.handle(IPC.pendingApprovalCommand, (event, command) => {
    const current = check(event);
    const { sender } = event;
    const id = sender.id;
    let document = tracked.get(sender);
    if (!document) {
      const state = { revision: 0 };
      tracked.set(sender, state);
      document = state;
      const discard = () => {
        state.revision++;
        approvals().discard(id);
      };
      sender.on("did-start-navigation", discard);
      sender.on("render-process-gone", discard);
      sender.once("destroyed", () => {
        sender.off("did-start-navigation", discard);
        sender.off("render-process-gone", discard);
        tracked.delete(sender);
        discard();
      });
    }
    const revision = document.revision;
    return approvals().command(id, command, () => document.revision === revision && current());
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
