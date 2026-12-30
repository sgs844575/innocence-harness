import { directory } from "@innocenceharness/plugin-mcp/directory";
import { createHash } from "node:crypto";
import { listMcpServers } from "@innocenceharness/plugin-mcp/settings";
import type { InnocenceConfig } from "@innocenceharness/harness-permissions";
import type { ConnectionBinding, ConnectionScope } from "@innocenceharness/plugin-mcp/connections";
import type { ToolActivityObserver } from "@innocenceharness/harness-tools";
import { connectionName, type connectionValidity } from "./connectionValidity";
import type { ConnectionFactory } from "../connections/contract";

type ProjectLoader = (root: string) => Promise<InnocenceConfig>;
type Authorize = NonNullable<ConnectionBinding["authorize"]>;
interface Runtime {
  servers: Record<string, unknown>;
  isComputerEnabled?: () => boolean;
  computerActivity?: ToolActivityObserver;
  authorizeServer?: (server: Parameters<Authorize>[0]) => ReturnType<Authorize>;
  connectionScope?: ConnectionScope;
}

const identity = (value: unknown) => createHash("sha256").update(JSON.stringify(value) ?? "null").digest("hex");

/** 服务名与配置来源来自同一次读取。项目显式停用也覆盖用户的同名服务。 */
export async function readMcpSettings(
  workspace: string, userRoot: string,
  loadProject: ProjectLoader = async root => ({ mcpServers: await listMcpServers(root) } as InnocenceConfig),
) {
  const read = async () => {
    const [project, user, root] = await Promise.all([
      loadProject(workspace).catch(() => undefined),
      listMcpServers({ directory: userRoot }).catch(() => undefined),
      directory(workspace),
    ]);
    // 读不到项目覆盖项时不能把停用误判成缺省。配置错误不阻断普通对话。
    const servers = project && user ? { ...user, ...project.mcpServers } : {};
    const source = (name: string) => Object.hasOwn(project?.mcpServers ?? {}, name) ? "project" as const : "user" as const;
    const signature = identity([!!project, !!user, root, Object.keys(servers).map(name => [source(name), name, servers[name]])]);
    return { config: { ...project, mcpServers: servers } as InnocenceConfig, servers, source, root, signature };
  };
  const snapshot = await read();
  let reading: ReturnType<typeof read> | undefined;
  function current() {
    // 一次重连批次内的并行核对共用读取，取完即释放。
    return reading ??= read().finally(() => { reading = undefined; });
  }
  return {
    ...snapshot, current,
    reusable: async () => (await current()).signature === snapshot.signature,
    sameRoot: async () => !!snapshot.root && identity((await current()).root) === identity(snapshot.root),
  };
}

export async function loadMcpSessionConfig(workspace: string, userRoot: string, loadProject: ProjectLoader) {
  return (await readMcpSettings(workspace, userRoot, loadProject)).config;
}

export function mcpServersFor(config: unknown, project: InnocenceConfig): Record<string, unknown> {
  if (config === undefined) return project.mcpServers ?? {};
  const servers = (config as { servers?: unknown } | null)?.servers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers))
    throw new Error("invalid mcp group config: servers must be an object");
  return servers as Record<string, unknown>;
}

/** 唯一的服务工厂装配面。按配置组和插件来源分开，即使它们声明相同的服务名。 */
export function prepareConnections(
  snapshot: Awaited<ReturnType<typeof readMcpSettings>>,
  defaults: Omit<Runtime, "servers" | "connectionScope">,
  createScope?: ConnectionFactory,
  verify?: ReturnType<typeof connectionValidity>,
  layers?: Record<string, "user" | "project">,
) {
  return (key: string, config?: unknown, plugin?: string, groupPath?: readonly string[]): Runtime => {
    const group = groupPath?.at(-1);
    const rootId = plugin ?? (groupPath ? "group:" + groupPath[0] : "mcp");
    const layer = layers?.[rootId];
    const servers = mcpServersFor(config, snapshot.config);
    const connectionScope = createScope?.({
      key,
      reusable: config === undefined ? snapshot.reusable : snapshot.sameRoot,
      describe(name) {
        const origin = config === undefined ? snapshot.source(name) : undefined;
        const fingerprint = identity([snapshot.root, layer, origin, servers[name]]);
        const source = plugin ? "plugin" : group || config !== undefined ? "group" : snapshot.source(name);
        return {
          identity: fingerprint, source, group, plugin, displayName: connectionName(name, plugin),
          async current() {
            if (!snapshot.root || await verify?.({ key, name, plugin, rootId, layer, definition: servers[name] }) === false) return false;
            const now = await snapshot.current();
            if (identity(snapshot.root) !== identity(now.root)) return false;
            if (config !== undefined) return true;
            return Object.hasOwn(now.servers, name) &&
              identity([now.root, layer, now.source(name), now.servers[name]]) === fingerprint;
          },
        };
      },
    });
    return { ...defaults, servers, ...(connectionScope && { connectionScope }) };
  };
}

export type PrepareConnections = ReturnType<typeof prepareConnections>;
