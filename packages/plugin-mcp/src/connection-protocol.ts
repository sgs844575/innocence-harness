import { ListToolsResultSchema, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import type { JsonSchema } from "@innocenceharness/harness-tools";
import type { ExtensionClient } from "./connections";
import { ConnectionFailure } from "./connectionFailure";

export interface ListedTool {
  name: string;
  description?: string;
  inputSchema: JsonSchema;
}

export async function initialize(client: ExtensionClient, version: string | undefined, signal: AbortSignal) {
  const result = await client.request<{ protocolVersion?: string }>("initialize", {
    protocolVersion: version ?? "2025-06-18",
    capabilities: { elicitation: {} },
    clientInfo: { name: "InnocenceHarness", version: "0.1.0" },
  }, { signal });
  signal.throwIfAborted();
  if (!result || typeof result !== "object" || Array.isArray(result) ||
      (result.protocolVersion !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(result.protocolVersion))) {
    throw new ConnectionFailure("protocol");
  }
  client.notify("notifications/initialized", {});
}

/** 任何一页不完整都不能发布半份工具清单；旧服务缺省参数模型沿用空对象。 */
export async function listTools(client: Pick<ExtensionClient, "request">, signal: AbortSignal): Promise<ListedTool[]> {
  const seen = new Set<string>();
  const result = new Map<string, ListedTool>();
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const raw = await client.request<{ tools: unknown[] }>("tools/list", cursor ? { cursor } : {}, { signal });
    if (!Array.isArray(raw?.tools) || result.size + raw.tools.length > 4096 || seen.size > 256) {
      throw new ConnectionFailure("protocol");
    }
    const page = ListToolsResultSchema.safeParse({
      ...raw,
      tools: raw.tools.map((tool) => tool && typeof tool === "object" && !("inputSchema" in tool)
        ? { ...tool, inputSchema: { type: "object" } } : tool),
    });
    if (!page.success) throw new ConnectionFailure("protocol");
    for (const tool of page.data.tools) {
      const { name } = tool;
      if (!name.trim() || name.length > 256 || /[\u0000-\u001f\u007f]/.test(name) || result.has(name)) {
        throw new ConnectionFailure("protocol");
      }
      result.set(name, tool);
    }
    cursor = page.data.nextCursor;
    if (cursor !== undefined) {
      if (!cursor || seen.has(cursor)) throw new ConnectionFailure("protocol");
      seen.add(cursor);
    }
  } while (cursor);
  return [...result.values()];
}

/** 宿主授权及传输可能迟到。撤销即解除本轮等待，迟到的异常也必须被消费。 */
export function active<T>(signal: AbortSignal, run: () => T | Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    signal.throwIfAborted();
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    const cleanup = () => signal.removeEventListener("abort", cancel);
    try {
      Promise.resolve(run()).then(
        (result) => { cleanup(); resolve(result); },
        (error) => { cleanup(); reject(error); },
      );
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
