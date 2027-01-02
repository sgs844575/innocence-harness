import fs from "node:fs";
import { WritePreventedError, type ExecutionScope, type ToolContext, type ToolResult } from "@innocenceharness/harness-tools";
import type { FileWriteActivity, FsPluginConfig } from "./config";
import { createPathBinding, FileTargetChanged, type FileTarget } from "./path-binding";
import { readContextKey, readSignature, sameSignature, type ReadFileRegistry } from "./read-state";

const localLeases = new Map<string, ExecutionScope>();

class FileBusy extends Error {
  constructor(readonly owner: ExecutionScope) {
    super("File in use. No changes written. Wait for the current write to finish, then use Read before proposing a new change.");
  }
}

function notify(config: FsPluginConfig, event: FileWriteActivity): void {
  try { config.writeActivity?.(event); }
  catch { /* 界面通知失败不改变持有者或写入结果。 */ }
}

/** 现存目标已按实际路径解析。新建时目录或文件大小写可能还没规范化。 */
function currentWriter(target: FileTarget, leases: Map<string, ExecutionScope>) {
  const writer = leases.get(target.physical);
  if (writer || (process.platform !== "win32" && process.platform !== "darwin")) return writer;
  for (const [key, owner] of leases) {
    if (key.toLowerCase() !== target.physical.toLowerCase()) continue;
    const held = fs.lstatSync(key, { bigint: true, throwIfNoEntry: false });
    // 大小写敏感目录中两个已证实不同的文件可同时修改。
    if (!held || !target.info || (held.dev === target.info.dev && held.ino === target.info.ino)) return owner;
  }
}

export function checkWrite(
  config: FsPluginConfig, registry: ReadFileRegistry | undefined, target: FileTarget, scope: ExecutionScope, digest?: string,
): string | undefined {
  const owner = currentWriter(target, config.writeLeases ?? localLeases);
  const saved = registry?.lookup(target.physical, readContextKey(scope))?.signature;
  if (owner) {
    // 从未读取的竞争者也不能在占用解除后直接重放刚失败的旧提案。
    if (!saved) registry?.record(target.physical, { version: "busy", mtimeMs: 0, size: 0 }, false, readContextKey(scope), true);
    throw new FileBusy(owner);
  }
  if (saved && (target.info ? !sameSignature(saved, readSignature(target.info, digest)) : saved.version !== "missing")) {
    throw new FileTargetChanged("磁盘文件在你本会话上次读取之后已被修改，原文已过期。");
  }
  return digest ?? saved?.digest;
}

/** 检查与占用之间不让出执行。只允许当初的调用对象释放，不能按可复用的调用号释放。 */
export function claimWrite(config: FsPluginConfig, target: FileTarget, scope: ExecutionScope) {
  const leases = config.writeLeases ?? localLeases;
  const owner = currentWriter(target, leases);
  if (owner) throw new FileBusy(owner);
  leases.set(target.physical, scope);
  notify(config, { kind: "writing", relative: target.relative, scope });
  return () => {
    if (leases.get(target.physical) === scope) leases.delete(target.physical);
    notify(config, { kind: "released", relative: target.relative, scope });
  };
}

/** 任务在批准后还会取一次资源。这个入口必须抛出拒绝，不能重新绑定到变化后的文件。 */
export function createWriteBinding(config: FsPluginConfig, registry?: ReadFileRegistry) {
  const binding = createPathBinding(true);

  function conflict(error: unknown, ctx: ToolContext, target = binding.approved(ctx.scope)): ToolResult | undefined {
    if (!target) return;
    const { scope } = ctx;
    const { relative } = target;
    if (error instanceof FileBusy) {
      notify(config, { kind: "busy", relative, scope, owner: error.owner });
      return { isError: true, writePrevented: true, content: error.message };
    }
    if (error instanceof FileTargetChanged) {
      // 即使首次提案是新建，下一次也不能盲目改为覆盖。
      registry?.record(target.physical, { version: "changed", size: 0, mtimeMs: 0 }, false, readContextKey(scope), true);
      notify(config, { kind: "changed", relative, scope });
      return {
        isError: true, writePrevented: true,
        content: "File changed. No changes written. Use Read again and propose a change based on the latest file. " + error.message,
      };
    }
  }
  return {
    conflict,
    execute: binding.execute,
    permission(ctx: ToolContext, input: string) {
      try { return binding.permission(ctx, input); }
      catch (error) {
        const result = conflict(error, ctx);
        if (result) throw new WritePreventedError(result.content);
        throw error;
      }
    },
  };
}
