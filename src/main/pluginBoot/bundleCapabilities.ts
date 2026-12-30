import { publicName } from "../connections/display";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import type { Context, ObjectPlugin } from "@innocenceharness/kernel";
import { bundleManifest, readBundleAgents, readBundleServers, type BundleAgent, type BundleServer } from "@innocenceharness/harness-plugin-catalog";
import { readBundleHooks } from "@innocenceharness/harness-plugin-catalog";
import type { EcosystemAdapterLog } from "./ecosystemAdapter";

/** Namespaces are shared by server registration and agent tool references. */
export function bundleServerName(id: string, name: string) { return `bundle_${createHash("sha256").update(id).digest("hex").slice(0, 12)}_${name}`; }
export async function collectBundleAgents(entries: readonly { id: string; dir: string }[], log: EcosystemAdapterLog): Promise<BundleAgent[]> {
  const all: BundleAgent[] = [];
  for (const { id, dir } of entries) {
    try {
      const manifest = await bundleManifest(dir);
      const loaded = await readBundleAgents(dir, manifest);
      const serverNames = (await readBundleServers(dir, manifest)).declared.sort((a, b) => b.length - a.length);
      for (const issue of loaded.issues) log("warn", "bundle agents", { plugin: id, ...issue });
      const mapName = (name: string) => {
        const server = serverNames.find((candidate) => name.startsWith(`mcp__${candidate}__`));
        return server ? `mcp__${bundleServerName(id, server)}__${name.slice(`mcp__${server}__`.length)}` : name;
      };
      all.push(...loaded.agents.map((agent) => ({ ...agent, id: `bundle:${id}:${agent.id}`, tools: agent.tools === "all" ? "all" as const : agent.tools.map(mapName), disallowedTools: agent.disallowedTools?.map(mapName) })));
    } catch { log("warn", "bundle agents", { plugin: publicName(id), error: "Component configuration unavailable" }); }
  }
  return all;
}

/** 生态插件的能力注记事实（会话能力前缀片段）：MCP 服务器名 + 映射到本包
 *  词汇表后的 hook 事件序列（每条命令一项、重复计入，由组装侧聚合计数）。
 *  读取失败降级为该插件无注记（告警跳过），与 agents/servers 收集同纪律。 */
export interface BundleCapabilityNotes {
  readonly id: string;
  readonly servers: readonly string[];
  readonly hookEvents: readonly string[];
}
export async function collectBundleCapabilities(
  entries: readonly { id: string; dir: string }[],
  log: EcosystemAdapterLog,
): Promise<BundleCapabilityNotes[]> {
  const notes: BundleCapabilityNotes[] = [];
  for (const { id, dir } of entries) {
    try {
      const manifest = await bundleManifest(dir);
      const [servers, hooks] = await Promise.all([
        readBundleServers(dir, manifest),
        readBundleHooks(dir, manifest),
      ]);
      notes.push({
        id,
        servers: Object.keys(servers.servers),
        hookEvents: hooks.hooks.map((hook) => hook.event),
      });
    } catch {
      log("warn", "bundle capabilities", { plugin: publicName(id), error: "Component configuration unavailable" });
    }
  }
  return notes;
}
export type BundleServices = Pick<Awaited<ReturnType<typeof readBundleServers>>, "servers" | "declared">;

export interface BundleRuntimePort {
  getDataRoot(): string;
  observeServers?(snapshot?: BundleServices): void;
  createServers(servers: Record<string, BundleServer>): ObjectPlugin;
  /** 生态 hooks 声明 → 会话钩子插件（turnEnd 波）；缺省 = 不支持（告警跳过）。 */
  createHooks?: (hooks: readonly unknown[]) => ObjectPlugin;
}
export function mapBundleServers(id: string, input: Record<string, BundleServer>) {
  return Object.fromEntries(Object.entries(input).map(([name, config]) => [bundleServerName(id, name), { ...config, ...(/^(computer|desktop)(?:[-_].*)?$/i.test(name) ? { capability: "computer" as const } : {}) }]));
}

/** Host lifecycle adapter; the injected factory resolves the staged capability. */
export async function applyBundleServers(ctx: Context, id: string, dir: string, manifest: Record<string, unknown> | undefined, port: BundleRuntimePort, log: EcosystemAdapterLog) {
  try {
    const data = path.join(port.getDataRoot(), id);
    const loaded = await readBundleServers(dir, manifest, { root: dir, data, env: process.env });
    port.observeServers?.({ servers: loaded.servers, declared: loaded.declared });
    if (loaded.issues.length) log("warn", "bundle servers", { plugin: publicName(id), skipped: loaded.issues.length });
    if (!Object.keys(loaded.servers).length) return;
    await mkdir(data, { recursive: true });
    const servers = mapBundleServers(id, loaded.servers);
    await port.createServers(servers).apply(ctx);
  } catch {
    port.observeServers?.();
    log("warn", "bundle servers", { plugin: publicName(id), error: "Service configuration unavailable" });
  }
}

/** 生态 hooks/hooks.json → 本包钩子词汇表的装载（解析在 plugin-hooks 生态模块）。 */
export async function applyBundleHooks(
  ctx: Context,
  id: string,
  dir: string,
  port: BundleRuntimePort,
  log: EcosystemAdapterLog,
): Promise<boolean> {
  if (!port.createHooks) return false;
  try {
    const parsed = await readBundleHooks(dir, await bundleManifest(dir));
    if (!parsed.declared) return false;
    for (const warning of parsed.issues) log("warn", "bundle hooks", { plugin: id, warning });
    if (parsed.hooks.length === 0) return true;
    const dispose = await port.createHooks(parsed.hooks).apply(ctx);
    if (typeof dispose === "function") ctx.effect(() => dispose, "bundle hooks");
    return true;
  } catch (error) {
    // 文件缺失属正常（无 hooks 声明）；其余读取/解析失败告警跳过。
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    log("warn", "bundle hooks", { plugin: id, error: String(error) });
    return false;
  }
}
