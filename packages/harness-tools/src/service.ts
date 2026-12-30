import type { Context } from "@innocenceharness/kernel";
import type { ToolSpec } from "./provider";
import type { Tool } from "./tool";
import type { ToolExecutionMiddleware } from "./tool-execution";

// Services are typed on `Context` through declaration merging by their
// publisher (kernel ServiceTable contract). The member is live only while
// the ToolsPlugin fiber publishing it is active; before load and after its
// unwind the property is absent at runtime.
declare module "@innocenceharness/kernel" {
  interface Context {
    tools: ToolsService;
  }
}

/** Error code for the required permission-resource gate. */
export const TOOL_PERSISTENCY_POLICY_REQUIRED = "tool-persistence-policy-required";

/**
 * Thrown when a Tool lacks permissionResource.
 */
export class ToolPersistenceError extends Error {
  readonly code = TOOL_PERSISTENCY_POLICY_REQUIRED;

  constructor(toolName: string, member: "permissionResource") {
    super(
      `tool ${toolName} must implement ${member} (${TOOL_PERSISTENCY_POLICY_REQUIRED}): ` +
        "every Tool has to declare its permission resource",
    );
    this.name = "ToolPersistenceError";
  }
}

/** 每个动态来源独持一份句柄，不允许按名称删除其他来源的工具。 */
export interface ToolGroup {
  /** 最近一次清单中有新名称因会话累计上限未登记。 */
  readonly limited?: boolean;
  /** 完整替换本组，返回实际登记成功的工具。已释放的组不能复活。 */
  replace(tools: readonly Tool[]): readonly Tool[];
  dispose(): void;
}

function validateTool(tool: Tool): void {
  if (typeof tool.permissionResource !== "function") {
    throw new ToolPersistenceError(tool.name, "permissionResource");
  }
}

// 限制连续更换清单的累计开销。保留已知名称，饱和时只拒绝新名称，不能按时间淘汰授权归属。
const MAX_DYNAMIC_NAMES = 16_384;

function createToolGroup(registry: Map<string, Tool>, reserved: Map<string, symbol>): ToolGroup {
  const owner = Symbol();
  const owned = new Map<string, Tool>();
  let disposed = false;
  let limited = false;
  const clear = () => {
    for (const [name, tool] of owned) {
      if (registry.get(name) === tool) registry.delete(name);
    }
    owned.clear();
  };
  return {
    get limited() { return limited; },
    replace(tools) {
      if (disposed) return [];
      // 先完整校验，失败时保持旧清单。重名仍由先登记者持有。
      const next = new Map<string, Tool>();
      let size = reserved.size;
      let skipped = false;
      for (const tool of tools) {
        validateTool(tool);
        if (next.has(tool.name) || (reserved.has(tool.name) && reserved.get(tool.name) !== owner)) continue;
        if (registry.has(tool.name) && registry.get(tool.name) !== owned.get(tool.name)) continue;
        if (!reserved.has(tool.name)) {
          if (size >= MAX_DYNAMIC_NAMES) { skipped = true; continue; }
          size++;
        }
        next.set(tool.name, tool);
      }
      clear();
      limited = skipped;
      for (const [name, tool] of next) {
        reserved.set(name, owner);
        registry.set(name, tool);
        owned.set(name, tool);
      }
      return [...owned.values()];
    },
    dispose() {
      disposed = true;
      clear();
    },
  };
}

/** Tools registration surface published by {@link ToolsPlugin} under "tools". */
export interface ToolsService {
  /**
   * Registers a tool through the permission-resource gate: duplicate names
   * are rejected, and a Tool missing `permissionResource` throws
   * {@link ToolPersistenceError}.
   */
  register(tool: Tool): void;
  createGroup?(): ToolGroup;
  get(name: string): Tool | undefined;
  /** Provider-facing descriptions of every registered tool. */
  specs(): ToolSpec[];
  /**
   * Registers execution-time middleware around every tool invocation.
   * Registration order is preserved; later registrations wrap closer to the
   * tool (inner layers), earlier ones run first.
   */
  registerMiddleware(middleware: ToolExecutionMiddleware): void;
  /** Execution middleware in registration order (later = inner layer). */
  middlewares(): readonly ToolExecutionMiddleware[];
}

/**
 * Tools spine service plugin. `apply` publishes a {@link ToolsService} under
 * "tools" on the scope owning the plugin context and returns the withdraw
 * handle, so the service disappears when the plugin fiber unwinds.
 */
export const ToolsPlugin: { name: "harness-tools"; apply(ctx: Context): () => void } = {
  name: "harness-tools",
  apply(ctx) {
    const registeredTools = new Map<string, Tool>();
    // 会话允许按工具名与资源生效。组清空、断线甚至释放后仍保留名字归属，
    // 避免另一来源接管旧授权。只留名字与标识，绝不留旧工具、连接或注册回调。
    const reserved = new Map<string, symbol>();
    /** Execution middleware in registration order (later = inner layer). */
    const registeredMiddlewares: ToolExecutionMiddleware[] = [];

    const service: ToolsService = {
      register: (tool) => {
        if (registeredTools.has(tool.name) || reserved.has(tool.name)) {
          throw new Error(`duplicate tool registration: ${tool.name}`);
        }
        validateTool(tool);
        registeredTools.set(tool.name, tool);
      },
      createGroup: () => createToolGroup(registeredTools, reserved),
      get: (name) => registeredTools.get(name),
      specs: () => {
        // 动态清单刷新会改变登记顺序。只稳定模型投影，不缓存旧声明或改变鉴权归属。
        const fixed: Tool[] = [];
        const dynamic: Tool[] = [];
        for (const [name, tool] of registeredTools) {
          (reserved.has(name) ? dynamic : fixed).push(tool);
        }
        dynamic.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        return fixed.concat(dynamic).map((t) => ({
          name: t.name,
          description: t.description,
          readOnly: t.readOnly,
          parameters: t.parameters,
        }));
      },
      registerMiddleware: (middleware) => {
        registeredMiddlewares.push(middleware);
      },
      middlewares: () => registeredMiddlewares,
    };

    return ctx.provide("tools", service);
  },
};
