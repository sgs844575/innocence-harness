import {
  observeToolActivity, type Tool, type ToolContext, type ToolsService, type ToolResult,
} from "@innocenceharness/harness-tools";
import { COMPUTER_DISABLED, isComputerCapability } from "./computerAccess";
import type { ListedTool } from "./connection-protocol";
import type { McpPluginOptions } from "./connection-options";
import { unavailable } from "./connection-calls";

type Dispatch = (
  tool: string, method: string, args: Record<string, unknown>, ctx: ToolContext,
) => Promise<ToolResult>;

/** 每个会话订阅持有独立的登记组与工具闭包，不随连接共享授权或活动记录。 */
export class ConnectionTools {
  private readonly group;
  private revision = 0;
  count = 0;
  conflict = false;
  get limited() { return this.group?.limited === true; }

  constructor(
    private readonly service: ToolsService,
    private readonly options: McpPluginOptions,
    private readonly server: string,
  ) {
    this.group = service.createGroup?.();
  }

  update(definitions: readonly ListedTool[], dispatch: Dispatch): void {
    const revision = ++this.revision;
    const tools: Tool[] = [];
    for (const definition of definitions) {
      const computer = isComputerCapability(this.server, this.options.servers[this.server]) ||
        isComputerCapability(definition.name);
      if (computer && this.options.isComputerEnabled?.() === false) continue;
      const name = `mcp__${this.server}__${definition.name}`;
      tools.push({
        name,
        description: definition.description ?? `MCP tool ${this.server}/${definition.name}`,
        readOnly: false,
        sideEffect: "unknown",
        parameters: structuredClone(definition.inputSchema),
        permissionResource: () => ({ action: "call", kind: "mcp", scope: `${this.server}/${definition.name}` }),
        execute: async (args, ctx) => {
          if (revision !== this.revision) return unavailable();
          if (computer && this.options.isComputerEnabled?.() === false) {
            return { content: COMPUTER_DISABLED, isError: true };
          }
          return observeToolActivity(computer ? this.options.computerActivity : undefined,
            name, ctx, () => dispatch(name, definition.name, args, ctx));
        },
      });
    }
    if (this.group) {
      this.count = this.group.replace(tools).length;
      this.conflict = this.count !== tools.length;
      return;
    }
    // 兼容只实现静态登记的旧宿主，旧闭包仍受代次保护。
    this.count = 0;
    for (const tool of tools) {
      try { this.service.register(tool); this.count++; } catch { /* 同名由先登记者持有。 */ }
    }
    this.conflict = this.count !== tools.length;
  }

  clear(): void {
    this.revision++;
    this.count = 0;
    this.conflict = false;
    this.group?.replace([]);
  }

  dispose(): void {
    this.revision++;
    this.count = 0;
    this.conflict = false;
    this.group?.dispose();
  }
}
