import { ipcMain, type IpcMainInvokeEvent, type WebContents } from "electron";
import path from "node:path";
import {
  connectionChannels as channels, type ConnectionSessionRef, type ConnectionTarget, type ConnectionRetry,
} from "../../shared/extensionConnectionsIpc";
import type { ConnectionHost } from "./host";
import { authorizeWorkspaceRoot } from "../mcpAuthorization";

const segment = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9][\w.-]{0,127}$/.test(value);

function session(value: unknown, size = 2): value is ConnectionSessionRef {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== size) return false;
  const { sessionId, createdAt } = value as ConnectionSessionRef;
  return segment(sessionId) && Number.isSafeInteger(createdAt) && createdAt >= 0;
}
function connection(value: unknown, size = 3): value is ConnectionTarget {
  return session(value, size) && segment((value as ConnectionTarget).connectionId);
}
function retry(value: unknown): value is ConnectionRetry {
  return connection(value, 4) && Number.isSafeInteger((value as ConnectionRetry).version)
    && (value as ConnectionRetry).version >= 0;
}

export function registerConnectionIpc(
  owner: () => WebContents | undefined,
  service: () => Pick<ConnectionHost, "list" | "retry" | "workspace">,
  roots: () => readonly string[],
) {
  const check = ({ sender, senderFrame }: IpcMainInvokeEvent) => {
    if (!sender || !senderFrame || sender !== owner() || sender.isDestroyed() || sender.mainFrame !== senderFrame)
      throw new Error("Invalid message source");
  };
  ipcMain.handle(channels.listConnections, (event, target: unknown, current?: unknown) => {
    check(event);
    if (!(target === null || segment(target) || session(target)) || (current !== undefined && !session(current)))
      throw new Error("Invalid selection");
    try { return service().list(target, current); }
    catch { throw new Error("Connections unavailable"); }
  });
  ipcMain.handle(channels.retryConnection, async (event, request: unknown) => {
    check(event);
    if (!retry(request)) return { ok: false };
    try { return await service().retry(request, () => { check(event); return true; }); }
    catch { return { ok: false }; }
  });
  ipcMain.handle(channels.connectionWorkspace, async (event, request: unknown) => {
    check(event);
    if (!connection(request)) return null;
    try {
      const root = service().workspace(request);
      if (!root || !path.isAbsolute(root)) return null;
      const known = () => roots().find(name => name && path.isAbsolute(name) && !path.relative(name, root));
      const configured = known();
      if (!configured) return null;
      await authorizeWorkspaceRoot(root, configured);
      check(event);
      return known() && service().workspace(request) === root ? root : null;
    } catch { return null; }
  });
}
