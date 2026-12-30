import { appDataRoot } from "./appDataRoot";
import { ipcMain } from "electron";
import { McpSettingsChannels as channels } from "../shared/mcpSettingsIpc";
import { createMcpSettingsService } from "./mcpSettingsService";
import { extensionConnections, getHarnessSettings } from "./harnessGlue";
import { listSessions } from "./sessions";

export function connectionRoots() {
  return [getHarnessSettings().workspaceRoot, ...listSessions().map((s) => s.workspaceRoot ?? "")];
}

export function registerMcpSettingsIpc(): void {
  const service = createMcpSettingsService(connectionRoots, appDataRoot);
  ipcMain.handle(channels.mcpSettingsWorkspaces, () => service.mcpSettingsWorkspaces());
  ipcMain.handle(channels.mcpSettingsList, (_e, root) => service.mcpSettingsList(root));
  ipcMain.handle(channels.mcpSettingsSave, async (_e, root, name, entry, create) => {
    await service.mcpSettingsSave(root, name, entry, create);
    await extensionConnections.revalidate();
  });
  ipcMain.handle(channels.mcpSettingsImport, async (_e, root, text) => {
    const result = await service.mcpSettingsImport(root, text);
    if (result.imported.length) await extensionConnections.revalidate();
    return result;
  });
}
