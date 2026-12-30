
import path from "node:path";
import type { PermissionRequest, ToolCallInfo } from "./policy";
import { resolveWorkspaceTarget } from "./workspace-path";

const PATH_ARGUMENT_KEYS = ["path", "file_path", "filePath", "absolute_path"] as const;
const fileTools = new Set(["Read", "Write", "Edit", "Glob", "Grep"]);

function pathApi(root: string): typeof path.posix {
  const unc = process.platform === "win32" ? /^[\\/]{2}/ : /^\\\\/;
  return /^[a-zA-Z]:/.test(root) || unc.test(root) ? path.win32 : path.posix;
}

function relativeName(api: typeof path.posix, root: string, target: string) {
  const relative = api.relative(root, target);
  if (relative === ".." || relative.startsWith(".." + api.sep) || api.isAbsolute(relative))
    return target.split(api.sep).join("/");
  return relative ? relative.split(api.sep).join("/") : ".";
}

/** 只有规范目标参与允许判定。请求里有已经核实过的短名时，旧规则也能据此拒绝。 */
function views(call: ToolCallInfo, workspaceRoot?: string) {
  if (!workspaceRoot) return { normalized: call };
  const api = pathApi(workspaceRoot);
  const root = api.resolve(workspaceRoot);
  const args = { ...call.args };
  const original: Record<string, string> = {};
  let checked: string | undefined;
  for (const key of PATH_ARGUMENT_KEYS) {
    const value = args[key];
    if (typeof value !== "string" || !value) continue;
    const input = value.replaceAll("\\", "/");
    const target = api.resolve(root, input);
    if (api === path.win32 && process.platform === "win32") {
      const resolved = resolveWorkspaceTarget(workspaceRoot, input);
      args[key] = resolved?.relative ?? target.split(api.sep).join("/");
      if (key === "path") checked = resolved?.relative;
      if (resolved?.suppliedRelative) original[key] = resolved.suppliedRelative;
    } else args[key] = relativeName(api, root, target);
  }
  const normalized = { ...call, args };
  const denial = Object.keys(original).length ? { ...call, args: { ...args, ...original } } : undefined;
  return { normalized, denial, checked };
}

export function normalizeRulePaths(call: ToolCallInfo, workspaceRoot?: string): ToolCallInfo {
  return views(call, workspaceRoot).normalized;
}

export function permissionPaths(request: PermissionRequest, workspaceRoot?: string) {
  const { toolName, args, resource } = request;
  const result = views({ toolName, args }, workspaceRoot);
  // 别名、权限资源与执行目录必须在判定时一致。重核遇忙也不能回落成另一条可授权的路径。
  const scoped = workspaceRoot && process.platform === "win32" && pathApi(workspaceRoot) === path.win32 &&
    fileTools.has(toolName) && (resource.kind === "path" || resource.kind === "search") &&
    typeof args.path === "string" && args.path && typeof resource.scope === "string" &&
    resource.scope && !path.isAbsolute(resource.scope) && !resource.scope.includes("\\") &&
    resource.scope !== ".." && !resource.scope.startsWith("../") && path.posix.normalize(resource.scope) === resource.scope;
  return { ...result, mismatch: !!scoped && result.checked !== resource.scope };
}
