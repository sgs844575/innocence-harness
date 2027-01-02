import path from "node:path";
import { bundleManifest, readBundleServers } from "@innocenceharness/harness-plugin-catalog";
import type { PluginInventory } from "../shared/ipc";
import { mcpServersFor, readMcpSettings } from "./pluginBoot/mcpConfiguration";

export interface SkillDeclarationEnvironment {
  workspaceRoot: string;
  /** 应用数据根；用户 MCP 设置服务以 { directory } 读取其 config.json。 */
  userDataRoot: string;
  builtinRoot: string;
  pluginRoot: string;
  onUnavailable?(reason: string): void;
}

const BUILTIN_LAYER_IDS = new Set(["builtin-skills", "computer"]);

/** 只读取服务声明；不展开环境、不建立连接，也不执行任何探测。 */
export async function declaredMcpServices(input: SkillDeclarationEnvironment, inventory: PluginInventory): Promise<string[]> {
  const names = new Set<string>();
  const active = new Set(inventory.filter((entry) => entry.state === "active").map((entry) => entry.id));
  if (active.has("mcp")) {
    try {
      const settings = await readMcpSettings(input.workspaceRoot, input.userDataRoot);
      // 名称只参与工具分类，不进入 DTO；按声明标识收集，避免把合法服务名误判为缺失。
      for (const name of Object.keys(mcpServersFor(undefined, settings.config))) names.add(name);
    } catch { input.onUnavailable?.("mcp-declarations-unavailable"); }
  }
  for (const entry of inventory) {
    if (entry.state !== "active" || BUILTIN_LAYER_IDS.has(entry.id)) continue;
    for (const root of [path.join(input.pluginRoot, entry.id), path.join(input.builtinRoot, entry.id)]) {
      try {
        const manifest = await bundleManifest(root);
        if (!manifest) continue;
        for (const name of (await readBundleServers(root, manifest)).declared) names.add(name);
        break;
      } catch { input.onUnavailable?.("bundle-declarations-unavailable"); }
    }
  }
  return [...names];
}
