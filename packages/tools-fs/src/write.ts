import { PATH_DESCRIPTION, requireString, workspaceTarget } from "./paths";
import type { FileTarget } from "./path-binding";
import { writeObserved } from "./observed-write";
import { createWriteBinding } from "./write-guard";
import type { ReadFileRegistry } from "./read-state";
import type { FsPluginConfig } from "./config";
import type { Tool, ToolContext } from "@innocenceharness/harness-tools";

/** Create or overwrite a file (mkdir -p for parent directories). */
export function createWriteTool(config: FsPluginConfig = {}, registry?: ReadFileRegistry): Tool {
  const binding = createWriteBinding(config, registry);
  return {
    name: "Write",
    description:
      "Create a text file or replace its entire contents. Supply non-empty text. Prefer Edit for targeted changes.",
    readOnly: false,
    sideEffect: "paths",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: PATH_DESCRIPTION },
        content: { type: "string", minLength: 1, description: "The complete, non-empty file contents." },
      },
      required: ["path", "content"],
    },
    async validateArgs(args) {
      requireString(args, "path");
      requireString(args, "content");
    },
    permissionResource(args, ctx: ToolContext) {
      return {
        action: "write",
        kind: "path",
        ...binding.permission(ctx, requireString(args, "path")),
      };
    },
    async execute(args, ctx: ToolContext) {
      const input = requireString(args, "path");
      const target = workspaceTarget(ctx.workspaceRoot, input);
      const content = requireString(args, "content");
      let selected: FileTarget | undefined;
      try {
        selected = binding.execute(ctx, input, target);
        await writeObserved({
          source: "write", target: selected.absolute, content, workspaceRoot: ctx.workspaceRoot, scope: ctx.scope,
        }, config, selected, ctx.signal, registry);
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        // 同 Edit：失败原因走 isError 结果返回，避免被 loop 兜底成通用文案。
        return binding.conflict(err, ctx, selected) ?? {
          content: `写入文件失败：${err instanceof Error ? err.message : String(err)}`,
          isError: true,
        };
      }
      return { content: `已写入 ${target.relative}（${content.length} 字符）` };
    },
  };
}

/** Zero-config Write tool（默认：persisted args 正文全量保留）。 */
export const writeTool: Tool = createWriteTool();
