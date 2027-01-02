import fs, { type BigIntStats } from "node:fs";
import path from "node:path";
import type { ExecutionScope, ToolContext } from "@innocenceharness/harness-tools";
import type { WorkspaceTarget } from "@innocenceharness/harness-permissions";
import { workspaceTarget } from "./paths";

export interface FileTarget extends WorkspaceTarget {
  root: string;
  input: string;
  write: boolean;
  physical: string;
  resolvedScope?: string;
  nodes: string[];
  info?: BigIntStats;
}

const unsafe = () => new Error("路径越出工作区或包含不安全链接");
export class FileTargetChanged extends Error {}
export const changed = () => new FileTargetChanged("The workspace path or file changed. Use Read to check the current target.");

function identity(info: BigIntStats) {
  return [info.dev, info.ino, info.birthtimeNs].join(":");
}

export function fileVersion(info: BigIntStats) {
  return [identity(info), info.size, info.mtimeNs, info.ctimeNs, info.mode, info.nlink].join(":");
}

/** 保留调用方路径拼法，但逐段检查工作区及以下每个现有节点。只读链接必须最终落在根内。 */
function inspect(root: string, input: string, write: boolean, target = workspaceTarget(root, input)): FileTarget {
  const base = path.resolve(root);
  const rootInfo = fs.lstatSync(base, { bigint: true });
  if (write && rootInfo.isSymbolicLink()) throw unsafe();
  const realRoot = fs.realpathSync.native(base);
  const actual = fs.statSync(base, { bigint: true });
  if (!actual.isDirectory()) throw new Error("ENOTDIR: workspace root is not a directory");
  const nodes = [identity(rootInfo) + "/" + identity(actual)];
  const parts = target.relative === "." ? [] : target.relative.split("/");
  let current = base;
  let linked = false;
  let physical = realRoot;
  let info: BigIntStats | undefined = actual;
  for (const [index, name] of parts.entries()) {
    current = path.join(current, name);
    info = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!info) {
      physical = path.join(physical, ...parts.slice(index));
      break;
    }
    const node = identity(info);
    if (info.isSymbolicLink()) {
      if (write) throw unsafe();
      linked = true;
      physical = workspaceTarget(realRoot, fs.realpathSync.native(current)).absolute;
      info = fs.statSync(physical, { bigint: true });
    } else {
      physical = path.join(physical, name);
    }
    if (!info.isDirectory() && !info.isFile()) throw unsafe();
    if (write && info.isFile() && info.nlink !== 1n) throw unsafe();
    if (index < parts.length - 1 && !info.isDirectory()) throw new Error("ENOTDIR: expected a directory");
    nodes.push(node + "/" + identity(info));
  }
  if (info) {
    const final = workspaceTarget(realRoot, fs.realpathSync.native(target.absolute)).absolute;
    if (path.relative(physical, final)) throw unsafe();
    physical = final;
  }
  const resolvedScope = path.relative(realRoot, physical).split(path.sep).join("/") || ".";
  return { ...target, input, root, write, physical, nodes, info, ...(linked && { resolvedScope }) };
}

/** 搜索逐个核实候选项。不能因扫描时目录被替换，就沿着新联接读取另一个目录。 */
export function searchCandidate(base: FileTarget, relative: string): FileTarget {
  verifyTarget(base);
  const target = inspect(base.root, relative, false);
  const actual = workspaceTarget(base.physical, target.physical);
  const expected = workspaceTarget(base.absolute, target.absolute);
  if (actual.relative !== expected.relative || !target.info?.isFile()) throw unsafe();
  return target;
}

function check(approved: FileTarget, now: FileTarget, exact: boolean, created = false) {
  if (approved.input !== now.input || approved.relative !== now.relative ||
      path.relative(approved.physical, now.physical) || approved.nodes.some((node, i) => now.nodes[i] !== node)) {
    throw changed();
  }
  // 读取可接受同一文件的新内容。写入不可沿用旧版本或新建许可覆盖新出现的文件。
  if (exact && approved.info?.isFile()) {
    if (!now.info || fileVersion(now.info) !== fileVersion(approved.info)) throw changed();
  } else if (exact && !approved.info && now.info && !created) throw changed();
}

/**
 * 任务捕获中间件也会询问同一执行的资源。第二次询问只能核对首次结果，
 * 不能在审批后把资源改绑到另一个文件。按作用域对象隔离，不依赖可重复的模型编号。
 */
export function createPathBinding(write = false) {
  const approvals = new WeakMap<ExecutionScope, FileTarget>();
  return {
    approved: (scope: ExecutionScope) => approvals.get(scope),
    permission(ctx: ToolContext, input: string) {
      const now = inspect(ctx.workspaceRoot, input, write);
      const approved = approvals.get(ctx.scope);
      if (approved) check(approved, now, write);
      if (!approved && ctx.scope) approvals.set(ctx.scope, now);
      return { scope: now.relative, ...(now.resolvedScope && { resolvedScope: now.resolvedScope }) };
    },
    execute(ctx: ToolContext, input: string, target?: WorkspaceTarget): FileTarget {
      const approved = approvals.get(ctx.scope);
      ctx.signal.throwIfAborted();
      const now = inspect(ctx.workspaceRoot, input, write, target);
      if (approved) check(approved, now, write);
      approvals.delete(ctx.scope);
      return now;
    },
  };
}

/** 从原始输入重算，防止已有短名改指、目录换件及操作期间的文件变化。 */
export function verifyTarget(target: FileTarget, created = false): FileTarget {
  const now = inspect(target.root, target.input, target.write);
  check(target, now, true, created);
  return now;
}

export function verifyHandle(target: FileTarget, info: BigIntStats, created = false): void {
  const now = verifyTarget(target, created);
  if (!info.isFile() || !now.info || fileVersion(info) !== fileVersion(now.info)) throw changed();
}
