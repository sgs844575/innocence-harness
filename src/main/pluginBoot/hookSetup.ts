import type { HookRunObserver } from "@innocenceharness/plugin-hooks";
import type { HookObserverFactory } from "../hookHistoryHost";

export interface HookLayer {
  hooks?: unknown;
  hookSource?: "project" | "user";
}

/** 采用同一次读取的来源和声明。项目显式空清单也覆盖用户配置。 */
export function effectiveHooks(project: unknown, user: unknown): HookLayer {
  if (project != null) return { hooks: project, hookSource: "project" };
  return user === undefined ? {} : { hooks: user, hookSource: "user" };
}

export interface HookSetup {
  getHooksConfig: () => Promise<unknown>;
  getWorkspaceRoot: () => string;
  isHostShuttingDown?: () => boolean;
  observer?: HookRunObserver;
}

/** 在装配时绑定观察端口。顶层钩子和每个插件使用独立的来源。 */
export function prepareHookSetup(
  layer: HookLayer, workspaceRoot: string, isHostShuttingDown?: () => boolean, observe?: HookObserverFactory,
) {
  const { hooks, hookSource } = layer;
  function setup(config: unknown, plugin?: string): HookSetup {
    let observer: HookRunObserver | undefined;
    try {
      observer = plugin === undefined ? observe?.(hookSource ?? "unknown") : observe?.("plugin", plugin);
    } catch { /* 记录不可用不改变钩子装配与授权。 */ }
    return {
      getHooksConfig: async () => config,
      getWorkspaceRoot: () => workspaceRoot,
      ...(isHostShuttingDown && { isHostShuttingDown }),
      ...(observer && { observer }),
    };
  }
  return { top: () => setup(hooks), contributed: (pluginId: string, config: unknown) => setup(config, pluginId) };
}
