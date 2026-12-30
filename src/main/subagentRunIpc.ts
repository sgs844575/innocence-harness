import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { IPC, type LiveSubagent, type SubagentHistoryEntry } from "../shared/ipc";
import { validToolId } from "../shared/toolIdentity";
import { listSubagentHistory, readableSession } from "./sessions";

/** 只有真实登记仍对应当前这次调用时，才能把档案的末条事件标为存活。 */
function reconcile(entries: SubagentHistoryEntry[], runs: LiveSubagent[], parent: string) {
  const active = new Map<string, LiveSubagent | null>();
  for (const run of runs) {
    if (run.parentSessionId !== parent || !validToolId(run.parentInvocationId)) continue;
    active.set(run.childId, active.has(run.childId) ? null : run);
  }
  const last = new Map<string, SubagentHistoryEntry>();
  for (const row of entries) {
    const event = row.event;
    const run = active.get(event.childId);
    if (!run || event.parentInvocationId !== run.parentInvocationId) continue;
    if (event.status === "started" || event.resumed) {
      last.set(event.childId, row);
    } else if (event.status !== "running") {
      last.delete(event.childId);
    } else if (last.has(event.childId)) {
      last.set(event.childId, row);
    }
  }
  for (const [childId, row] of last) {
    row.live = true;
    row.canCancel = active.get(childId)?.canCancel === true;
  }
  return entries;
}

export function registerSubagentRunIpc(
  owner: () => WebContents | undefined,
  list: () => LiveSubagent[],
  cancel: (sessionId: string, childId: string, invocationId: string) => boolean,
) {
  function check({ sender, senderFrame }: IpcMainInvokeEvent) {
    if (!senderFrame || owner() !== sender || sender.isDestroyed() || sender.mainFrame !== senderFrame)
      throw new Error("Invalid message source");
  }

  ipcMain.handle(IPC.subagentLive, event => {
    check(event);
    return list().filter(run => readableSession(run.parentSessionId));
  });
  ipcMain.handle(IPC.subagentHistory, (event, sessionId: unknown) => {
    check(event);
    if (!validToolId(sessionId) || !readableSession(sessionId)) throw new Error("Session unavailable");
    return reconcile(listSubagentHistory(sessionId), list(), sessionId);
  });
  ipcMain.handle(IPC.subagentCancel, (event, sessionId: unknown, childId: unknown, invocationId: unknown) => {
    check(event);
    return validToolId(sessionId) && validToolId(childId) && validToolId(invocationId) && !!readableSession(sessionId)
      && cancel(sessionId, childId, invocationId);
  });
}
