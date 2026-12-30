// Pushes the session list to the renderer after every store mutation, so the
// sidebar never depends on pull-style refreshes (or chat completion) to
// notice a new/retitled/deleted session.
import { IPC } from "../shared/ipc";
import { getMainWindow } from "./appWindow";
import * as sessions from "./sessions";

const metadataListeners = new Set<() => void>();

/** 允许活卡核实会话可见性。窗口重建期间仍维护主机状态。 */
export function onSessionMetadataChanged(listener: () => void) {
  metadataListeners.add(listener);
  return () => metadataListeners.delete(listener);
}

function metadataChanged() {
  for (const listener of metadataListeners) {
    try { listener(); } catch { /* 不影响会话存储和其他接收者。 */ }
  }
}

export function broadcastSessions(): void {
  metadataChanged();
  const win = getMainWindow();
  if (win && !win.isDestroyed()) {
    win.webContents.send(IPC.sessionsChanged, sessions.listSessions());
  }
}

export function broadcastSidebar(): void {
  metadataChanged();
  const win = getMainWindow();
  if (win && !win.isDestroyed()) {
    win.webContents.send(IPC.sidebarChanged, sessions.getSidebarState());
  }
}
