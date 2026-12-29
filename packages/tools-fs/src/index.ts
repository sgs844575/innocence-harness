import type { Context } from "@innocenceharness/kernel";
import { createEditTool } from "./edit";
import { createReadTool } from "./read";
import { createReadFileRegistry } from "./read-state";
import { createGlobTool, createGrepTool } from "./search";
import { createWriteTool } from "./write";
import type { FsPluginConfig } from "./config";

export { createEditTool, editTool } from "./edit";
export { planFileChange } from "./file-change";
export { createReadTool } from "./read";
export {
  createReadFileRegistry,
  readContextKey,
  renderReadStateNote,
  type ReadFileRecord,
  type ReadFileRegistry,
  type ReadFileSignature,
} from "./read-state";
export { createGlobTool, createGrepTool, globTool, grepTool } from "./search";
export { createWriteTool, writeTool } from "./write";
export { resolveWithin, walkFiles, IGNORED_DIRS } from "./paths";
export type { FsPluginConfig } from "./config";

const registered = new WeakMap<object, "Edit" | "Write">();

/** 只认本模块通过内置工厂注册的原实例。工具名、方法拷贝或相同参数都不能替代身份。 */
export function isFileChangeTool(toolName: "Edit" | "Write", tool: unknown): boolean {
  return (toolName === "Edit" || toolName === "Write") &&
    typeof tool === "object" && tool !== null && registered.get(tool) === toolName;
}

/**
 * Filesystem tools plugin factory — registers Read/Write/Edit/Glob/Grep.
 * The staged default export is THIS factory: hosts assemble the config from
 * the session's settings snapshot (enhancedFindGrep → searchEngine); the
 * zero-config defaults match the settings defaults.
 */
export function createFsPlugin(config: FsPluginConfig = {}) {
  const recoverable = config.allowFileChangeRecovery === true;
  return {
    name: "fs",
    apply(ctx: Context) {
      // 会话级已读登记（M2 文件状态跟踪）：apply 每次会话组装运行，注册表随
      // 会话闭包生灭；子代理运行经 scope.parentInvocationId 自动分桶，不与
      // 父会话串读。
      const readFileRegistry = createReadFileRegistry();
      ctx.tools.register(createReadTool(readFileRegistry, config));
      const write = Object.freeze(createWriteTool(config));
      ctx.tools.register(write);
      // Edit 共享同一已读注册表：not_found 时可诊断“读取后磁盘被外部改动”
      // 的过期读取（并行会话/外部编辑器），给出准确重读指引。
      const edit = Object.freeze(createEditTool(readFileRegistry, config));
      ctx.tools.register(edit);
      ctx.tools.register(createGlobTool(config));
      ctx.tools.register(createGrepTool(config));
      if (recoverable) {
        registered.set(write, "Write");
        registered.set(edit, "Edit");
      }
      return () => {
        registered.delete(write);
        registered.delete(edit);
      };
    },
  };
}

/** Zero-config plugin. */
export const FsPlugin = createFsPlugin();

// Distribution default (kernel-loader unwrapExports convention): the factory,
// so a disk-loaded module resolves to the single entry point hosts configure.
export default createFsPlugin;
