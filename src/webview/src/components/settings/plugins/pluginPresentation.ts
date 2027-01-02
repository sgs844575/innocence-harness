import type { PluginInventoryEntry } from "../../../../../shared/ipc";
import type { InstalledPlugin } from "../../../../../shared/pluginCatalogIpc";
import type { Translate } from "./styles";
const READY_KIND_KEYS: Readonly<Record<string, string>> = {
  skill: "readySkill", skills: "readySkill",
  command: "readyCommand", commands: "readyCommand",
  runtime: "readyRuntime",
};
const COMPONENT_KIND_KEYS: Readonly<Record<string, string>> = {
  mcpServer: "mcpServers", mcpServers: "mcpServers",
  lspServer: "lspServers", lspServers: "lspServers",
  agent: "agents", agents: "agents",
  hook: "hooks", hooks: "hooks",
  apps: "apps", outputStyles: "outputStyles", dependencies: "dependencies", buildRequired: "buildRequired",
};
const COMPONENT_KIND_TOKEN = /^[a-z][A-Za-z0-9]*$/;
const GENERIC_COMPONENT_KEY = "settings.plugins.component.other";

export function pluginComponentLabel(value: string, t: Translate): string {
  const [kind] = value.split(":");
  // 宿主自由文本（含冒号）不是类别标识；仅标识符形状才进入字典。
  if (!COMPONENT_KIND_TOKEN.test(kind)) return value;
  const ready = Object.hasOwn(READY_KIND_KEYS, kind) ? READY_KIND_KEYS[kind] : undefined;
  if (ready) return t(`settings.plugins.${ready}`);
  const component = Object.hasOwn(COMPONENT_KIND_KEYS, kind) ? COMPONENT_KIND_KEYS[kind] : undefined;
  return t(component ? `settings.plugins.component.${component}` : GENERIC_COMPONENT_KEY);
}
export function pluginPresentation(entry: PluginInventoryEntry, installed: InstalledPlugin | undefined, t: Translate): { title: string; description: string } {
  if (installed) return { title: installed.title, description: installed.description };
  const key = `settings.plugins.builtin.${entry.id}`;
  const title = t(key);
  const description = t(`${key}.desc`);
  return { title: title === key ? entry.title : title, description: description === `${key}.desc` ? entry.id : description };
}
