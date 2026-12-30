import type { DockTabInstance } from "../../state/dockTabs";

/** 宿主已经核实已有辅助会话。窗口重建后只恢复它的标签，不另建会话。 */
export function attachAuxiliary(tabs: DockTabInstance[], sessionId: string, createdAt: number): DockTabInstance[] {
  if (tabs.some(tab => tab.kind === "aux" && tab.sessionId === sessionId)) return tabs;
  return [...tabs, { id: "aux:" + sessionId, kind: "aux", sessionId, createdAt }];
}
