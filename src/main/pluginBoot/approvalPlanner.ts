import fs from "node:fs/promises";
import path from "node:path";
import { parseHookDefinitions } from "@innocenceharness/plugin-hooks";
import type { BuiltinSetResolution, PluginBoot } from "./compose";
import { bundleProbe, nativeProbe, scanUserPlugins, type UserPluginScanResult } from "./userPluginScan";
import type { PluginToggleSource } from "../plugin-toggles-local";
import type { ApprovalDraft } from "../pendingInputStore";
import type { FilePlanner } from "../pendingApprovalProof";

interface FileModule {
  planFileChange: FilePlanner;
  isFileChangeTool(name: "Write" | "Edit", tool: unknown): boolean;
}

interface PlannerOptions {
  boot(): Promise<PluginBoot>;
  toggles(): PluginToggleSource | undefined;
  recorded(id: string, turn: string, name: string, matches: (tool: unknown) => boolean): Promise<boolean>;
}

async function shadowed(root: string, ids: string[]) {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const names = new Set(ids.map((id) => id.toLowerCase()));
  for (const entry of entries) {
    if (!names.has(entry.name.toLowerCase())) continue;
    if (entry.isSymbolicLink()) return true;
    const file = path.join(root, entry.name, "dist", "index.js");
    try { await fs.lstat(file); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return false;
}

/** 组装与重核都必须通过。任一时点有不可复核的中间件，就只保留普通工具能力。 */
export async function canRecoverFileChanges(
  root: string, scanned: UserPluginScanResult, config: BuiltinSetResolution,
): Promise<boolean> {
  try {
    if (scanned.rootUnavailable || config.warnings.length || !config.active.includes("fs") ||
        config.active.some((id) => id.startsWith("group:")) || await shadowed(root, config.active)) return false;
    if (config.active.includes("hooks")) {
      const { hooks, warnings } = parseHookDefinitions(config.hooks);
      if (warnings.length || hooks.some((hook) => hook.event === "preToolCall")) return false;
    }
    return !scanned.descriptors.some((d) => d.format !== "client" && config.active.includes(d.id));
  } catch {
    return false;
  }
}

/** 冷启动只解析声明与内置模块。不装载用户插件，也不以文件写入代替无法复核的扩展策略。 */
export function createApprovalPlanner(ports: PlannerOptions) {
  return async (record: ApprovalDraft, capture: boolean): Promise<FilePlanner | null> => {
    const tool = record.tool;
    if (tool !== "Edit" && tool !== "Write") return null;
    try {
      const boot = await ports.boot();
      const scanned = await scanUserPlugins(boot.userRoot, [bundleProbe, nativeProbe]);
      if (scanned.rootUnavailable) return null;
      let invalid = false;
      const config = await boot.resolveBuiltinSet({
        workspaceRoot: record.workspaceRoot, userToggles: ports.toggles(), extraDescriptors: scanned.descriptors,
        logger: (level) => { if (level !== "info") invalid = true; },
      });
      if (invalid || !await canRecoverFileChanges(boot.userRoot, scanned, config)) return null;
      const module = await boot.builtinModule?.("fs") as FileModule | undefined;
      if (typeof module?.planFileChange !== "function" || typeof module.isFileChangeTool !== "function") return null;
      if (capture && !await ports.recorded(record.sessionId, record.turnId, tool, (item) => module.isFileChangeTool(tool, item))) return null;
      return module.planFileChange;
    } catch {
      return null;
    }
  };
}
