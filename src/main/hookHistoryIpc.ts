import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import { hookHistoryChannels, type HookHistoryClear, type HookHistoryRef } from "../shared/hookHistoryIpc";
import type { createHookHistoryHost } from "./hookHistoryHost";

type Host = Pick<ReturnType<typeof createHookHistoryHost>, "read" | "clear">;

const validId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id);

function reference(value: unknown, fields = 2): value is HookHistoryRef {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== fields) return false;
  const { sessionId, createdAt } = value as HookHistoryRef;
  return validId(sessionId) && Number.isSafeInteger(createdAt) && createdAt >= 0;
}

function validClear(value: unknown): value is HookHistoryClear {
  if (!reference(value, 3)) return false;
  const { tokens } = value as HookHistoryClear;
  return Array.isArray(tokens) && tokens.length > 0 && tokens.length <= 100 &&
    new Set(tokens).size === tokens.length && Array.from(tokens).every(t => typeof t === "string" && t.length === 36);
}

export function registerHookHistoryIpc(owner: () => WebContents | undefined, host: () => Host) {
  function checked(event: IpcMainInvokeEvent, command: (service: Host) => unknown) {
    const { sender, senderFrame } = event;
    if (!sender || !senderFrame || owner() !== sender || sender.isDestroyed() || sender.mainFrame !== senderFrame)
      throw new Error("Invalid message source");
    try { return command(host()); } catch { throw new Error("History unavailable"); }
  }

  ipcMain.handle(hookHistoryChannels.readHookHistory, (event, target: unknown, current?: unknown) => checked(event, service => {
    if (current !== undefined && !reference(current)) throw new Error();
    if (target === null || validId(target) || reference(target)) return service.read(target, current);
    throw new Error();
  }));
  ipcMain.handle(hookHistoryChannels.clearHookHistory, (event, request: unknown, current?: unknown) => checked(event, service => {
    if (!validClear(request) || (current !== undefined && !reference(current))) throw new Error();
    return service.clear(request, current);
  }));
}
