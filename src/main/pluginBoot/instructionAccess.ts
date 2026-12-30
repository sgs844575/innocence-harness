import fs from "node:fs/promises";
import path from "node:path";
import type { ObjectPlugin } from "@innocenceharness/kernel";
import type { PluginToggleSource } from "@innocenceharness/harness-electron";
import type { InstructionsPluginOptions } from "@innocenceharness/plugin-instructions";
import type { InspectInstructions } from "@innocenceharness/plugin-instructions/inspection";
import type { PluginBoot } from "./compose";

interface Builtin {
  default: unknown;
  inspectInstructions: InspectInstructions;
}

export type InstructionSurface = Pick<InstructionsPluginOptions, "onInstructionsAppended" | "isContinuationSession" | "startOnly" | "worktreeRoot"> & {
  instructionRoot?: string;
  instructionRootCurrent?(): boolean;
};
const loadedFactory = new WeakMap<PluginBoot, unknown>();

/** 实际插件仍从双根加载。仅确认属于内置实现后才交付记录端口。 */
export function instructionFactory(boot: PluginBoot, options: InstructionsPluginOptions): ObjectPlugin {
  return {
    name: "factory:instructions",
    async apply(ctx) {
      const create = await boot.importPlugin("instructions");
      loadedFactory.set(boot, create);
      if (typeof create !== "function") throw new Error("Invalid instructions factory");
      const { onInstructionsAppended, ...runtime } = options;
      let verified = false;
      if (onInstructionsAppended) {
        try {
          const builtin = await boot.builtinModule?.("instructions") as Builtin | undefined;
          verified = builtin?.default === create;
        } catch { /* 未核实的来源不记录为内置行为。 */ }
      }
      const plugin = await create(verified ? { ...runtime, onInstructionsAppended } : runtime);
      if (!plugin || typeof plugin.apply !== "function") throw new Error("Invalid instructions plugin");
      return plugin.apply(ctx);
    },
  };
}

/** 预览时不执行用户覆盖包，也不为读取设置而启动一个会话。 */
export async function instructionInspector(
  boot: PluginBoot, workspaceRoot: string, userToggles?: PluginToggleSource,
): Promise<InspectInstructions | "disabled" | "unavailable"> {
  try {
    const { entries, configurationGaps } = await boot.resolveBuiltinSet({ workspaceRoot, userToggles });
    if (configurationGaps?.some(gap => gap === "all" || typeof gap === "object" && gap.plugin === "instructions"))
      return "unavailable";
    const entry = entries.find(item => item.id === "instructions");
    if (!entry || entry.disabled) return "disabled";
    const override = await fs.lstat(path.join(boot.userRoot, "instructions")).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (override) return "unavailable";
    const builtin = await boot.builtinModule?.("instructions") as Builtin | undefined;
    if (loadedFactory.has(boot) && loadedFactory.get(boot) !== builtin?.default) return "unavailable";
    return typeof builtin?.inspectInstructions === "function" ? builtin.inspectInstructions : "unavailable";
  } catch { return "unavailable"; }
}
