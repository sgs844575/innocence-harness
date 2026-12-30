import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { bundleManifest, readBundleServers } from "@innocenceharness/harness-plugin-catalog";
import type { PluginBoot, BuiltinSetResolution } from "./compose";
import { bundleServerName, mapBundleServers, type BundleServices } from "./bundleCapabilities";
import { sessionCatalogKey } from "../sessionCatalogRevision";

type Entries = BuiltinSetResolution["entries"];
type Binding = {
  key: string;
  rootId?: string;
  layer?: "user" | "project";
  plugin?: string;
  name: string;
  definition: unknown;
};

async function bundleServices(dir: string, id: string, dataRoot: () => string) {
  const manifest = await bundleManifest(dir);
  if (typeof manifest?.name !== "string") return;
  const { servers, declared } = await readBundleServers(dir, manifest, {
    root: dir, data: path.join(dataRoot(), id), env: process.env,
  });
  return { servers, declared };
}

/** 按实际装配来源复核。读取错误时不继续使用旧的权限或凭据。 */
export function connectionValidity(
  previous: Entries,
  load: () => ReturnType<PluginBoot["resolveBuiltinSet"]>,
  pluginDirs: ReadonlyMap<string, string>,
  dataRoot: () => string,
) {
  const epoch = sessionCatalogKey();
  const groups = (entries: Entries) => entries.filter(e => e.id.startsWith("group:"))
    .map(({ id, config, disabled }) => ({ id, config, disabled }));
  let reading: ReturnType<typeof load> | undefined;
  return async (binding: Binding) => {
    const { entries, configurationGaps, configLayers } = await (reading ??= load().finally(() => { reading = undefined; }));
    const { key, name, definition, plugin, rootId, layer } = binding;
    if (rootId && configLayers?.[rootId] !== layer) return false;
    if (configurationGaps?.some(gap => gap === "all" ||
        (gap === "groups" ? !plugin && key !== "base" : gap.plugin === (plugin ?? "mcp")))) return false;
    if (plugin) {
      if (sessionCatalogKey() !== epoch || !entries.some(e => e.id === plugin && !e.disabled)) return false;
      const dir = pluginDirs.get(plugin);
      if (!dir) return false;
      const next = await bundleServices(dir, plugin, dataRoot);
      return !!next && sessionCatalogKey() === epoch && isDeepStrictEqual(mapBundleServers(plugin, next.servers)[name], definition);
    }
    if (key !== "base") return isDeepStrictEqual(groups(entries), groups(previous));
    const entry = entries.find(e => e.id === "mcp");
    return !!entry && !entry.disabled && isDeepStrictEqual(entry.config, previous.find(e => e.id === "mcp")?.config);
  };
}

export function connectionName(name: string, plugin?: string) {
  const prefix = plugin && bundleServerName(plugin, "");
  return prefix && name.startsWith(prefix) ? name.slice(prefix.length) : name;
}

/** 模型收到工具声明之前，复核配置层、空组和贡献服务。只核对声明，不启动任何服务。 */
export function connectionReuse(
  previous: BuiltinSetResolution,
  load: () => ReturnType<PluginBoot["resolveBuiltinSet"]>,
  pluginDirs: ReadonlyMap<string, string>,
  dataRoot: () => string,
) {
  const sources = new Map<string, BundleServices | undefined>();
  const facts = (snapshot: BuiltinSetResolution) => ({
    entries: snapshot.entries.filter(e => e.id === "mcp" || e.id.startsWith("group:") || pluginDirs.has(e.id))
      .map(e => [e.id, e.disabled, e.config, snapshot.configLayers?.[e.id]]),
    gaps: snapshot.configurationGaps?.filter(gap => typeof gap === "string" ||
      gap.plugin === "mcp" || pluginDirs.has(gap.plugin)),
  });
  const initial = facts(previous);
  return {
    observe(id: string, snapshot?: BundleServices) { sources.set(id, snapshot); },
    async current() {
      if (!isDeepStrictEqual(initial, facts(await load()))) return false;
      const results = await Promise.all([...sources].map(async ([id, initial]) => {
        const dir = pluginDirs.get(id);
        if (!dir) return false;
        try {
          const now = await bundleServices(dir, id, dataRoot);
          return !!now && isDeepStrictEqual(initial, now);
        } catch { return initial === undefined; }
      }));
      return results.every(Boolean);
    },
  };
}
