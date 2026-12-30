import type { CatalogPreset, SavedPreset } from "@innocenceharness/plugin-subagent";
import type { SubagentLifecycleEvent } from "./ipc";

/** 档案只保存工具轨迹。读回时也不采信旧文件中的实时预审字段。 */
export function archivedSubagentEvent(event: SubagentLifecycleEvent): SubagentLifecycleEvent {
  const { canCancel: _control, ...archived } = event;
  if (!event.tool || typeof event.tool !== "object") return archived;
  const { precheck: _precheck, permissionSource: _source, ...tool } = event.tool;
  return { ...archived, tool };
}

export type { CatalogPreset, SavedPreset };
export const SubagentSettingsChannels = {
  subagentWorkspaces: "subagent-settings:workspaces",
  subagentCatalog: "subagent-settings:catalog",
  subagentSave: "subagent-settings:save",
  subagentRemove: "subagent-settings:remove",
} as const;
export interface SubagentSettingsApi {
  subagentWorkspaces(): Promise<{ root: string; name: string }[]>;
  subagentCatalog(target: string | null): Promise<CatalogPreset[]>;
  subagentSave(target: string | null, preset: SavedPreset, create: boolean): Promise<void>;
  subagentRemove(target: string | null, id: string): Promise<void>;
}
