import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { IPC } from "../shared/ipc";
import type { PendingRequestRef, PendingRequestLocation, PendingRequestSnapshot } from "../shared/pendingRequestsIpc";

interface Requests {
  list(): PendingRequestSnapshot;
  locate(ref: PendingRequestRef): PendingRequestLocation;
}

function isRef(input: unknown): input is PendingRequestRef {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length !== 4) return false;
  const { requestId, sessionId, kind, serial } = input as PendingRequestRef;
  return typeof requestId === "string" && !!requestId.trim() && requestId.length <= 512 &&
    typeof sessionId === "string" && !!sessionId.trim() && sessionId.length <= 512 &&
    (kind === "permission" || kind === "question" || kind === "authorization") &&
    Number.isSafeInteger(serial) && serial > 0;
}

/** 只有当前主文档可查询。定位不读取原卡正文，也没有任何决定或授权入口。 */
export function registerPendingRequestsIpc(owner: () => WebContents | undefined, requests: () => Requests) {
  function check({ sender, senderFrame }: IpcMainInvokeEvent) {
    if (!senderFrame || owner() !== sender || sender.isDestroyed() || sender.mainFrame !== senderFrame)
      throw new Error("Invalid message source");
  }
  ipcMain.handle(IPC.listPendingRequests, (event) => {
    check(event);
    return requests().list();
  });
  ipcMain.handle(IPC.locatePendingRequest, (event, input: unknown): PendingRequestLocation => {
    check(event);
    return isRef(input) ? requests().locate(input) : { ok: false, reason: "expired" };
  });
}
