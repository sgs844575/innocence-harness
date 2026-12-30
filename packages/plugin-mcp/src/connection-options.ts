import { randomUUID } from "node:crypto";
import { directory } from "./directory";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256Hex, type ToolActivityObserver } from "@innocenceharness/harness-tools";
import type { ServerAuthorizationConfig } from "@innocenceharness/harness-auth/config";
import type { StdioServerOptions } from "./jsonrpc";
import type { WsServerOptions } from "./jsonrpc-ws";
import type { HttpServerOptions } from "./jsonrpc-http";
import type { ConnectionScope, ConnectionTransport, McpAuthorizationOutcome } from "./connections";
import type { ComputerCapability } from "./computerAccess";

export type ServerOptions = (
  | (StdioServerOptions & { type?: "stdio" })
  | (WsServerOptions & { type?: "ws" })
  | HttpServerOptions
) & ComputerCapability & { disabled?: boolean; oauth?: ServerAuthorizationConfig };

export interface McpPluginOptions {
  servers: Record<string, ServerOptions>;
  isComputerEnabled?: () => boolean;
  computerActivity?: ToolActivityObserver;
  /** 旧宿主独占连接时使用。共享宿主按每份订阅单独授权。 */
  authorizeServer?: (server: {
    name: string; url: string; oauth?: ServerAuthorizationConfig;
  }) => Promise<McpAuthorizationOutcome>;
  connectionScope?: ConnectionScope;
}

export function transportOf(options: ServerOptions): ConnectionTransport {
  if (!options || typeof options !== "object" || !("url" in options)) return "stdio";
  if (/^wss?:/i.test(options.url)) return "ws";
  return options.type === "sse" ? "sse" : "http";
}

// 只把摘要用作内存池键。保留参数、授权范围等数组次序，忽略普通映射的键顺序。
export function fingerprint(value: unknown): string {
  return sha256Hex(JSON.stringify(value, (_, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]]));
  }));
}

function environment(options: ServerOptions) {
  return "command" in options ? fingerprint({ ...process.env, ...options.env }) : undefined;
}

/** 把宿主的归属分区与真正交给传输的配置、工作目录、环境及逐份授权结果一同核实。 */
export async function connectionIdentity(
  name: string, options: ServerOptions, scope: ConnectionScope | undefined,
  partition: string | undefined, computer: boolean | undefined,
) {
  const project = scope?.workspaceRoot ?? "";
  const member = scope?.member;
  const cwd = "command" in options ? resolve(options.cwd ?? ".") : undefined;
  const directories = async () => {
    const root = directory(project);
    const work = cwd === project ? root : cwd ? directory(cwd) : undefined;
    return Promise.all([root, work]);
  };
  const [root, work] = await directories();
  const env = environment(options);
  const shared = root && (!cwd || work) && member?.trim() && partition?.trim();
  const base = shared ? fingerprint({ partition, name, options, root, work, env, computer }) : randomUUID();
  return {
    key: (effective: ServerOptions) => fingerprint({ base, effective }),
    async current() {
      if (!scope) return true;
      // 同名目录可能已被替换。曾经可核实的实际目录失效后不再复用旧凭据。
      const [nextRoot, nextWork] = await directories();
      return (!root || isDeepStrictEqual(root, nextRoot)) && (!work || isDeepStrictEqual(work, nextWork))
        && scope.workspaceRoot === project && scope.member === member && env === environment(options)
        && (!cwd || ("command" in options && cwd === resolve(options.cwd ?? ".")));
    },
  };
}

export function mergeHeaders(options: ServerOptions, headers: Record<string, string>): ServerOptions {
  if (!("url" in options)) return options;
  // 同名授权头按大小写不敏感覆盖，绝不让旧凭据与刚刚核实的值一起发出。
  const merged = new Headers(options.headers);
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== "string") throw new Error("Invalid authorization header.");
    merged.set(name, value);
  }
  return { ...options, headers: Object.fromEntries(merged) };
}
