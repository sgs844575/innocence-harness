import path from "node:path";
import type { ToolCallInfo } from "./policy";

const PATH_ARGUMENT_KEYS = ["path", "file_path", "filePath", "absolute_path"] as const;
const WINDOWS_ABSOLUTE = /^(?:[a-zA-Z]:[\\/]|\\\\)/;

/** Uses the declared root's path family even when inspecting foreign-platform fixtures. */
function pathApi(root: string): typeof path.posix {
  return /^[a-zA-Z]:/.test(root) || WINDOWS_ABSOLUTE.test(root) ? path.win32 : path.posix;
}

/**
 * Produces the rule-matching copy of path arguments. Workspace-contained paths
 * become relative POSIX paths with the target's original case preserved. Paths
 * outside the root remain conservative absolute paths in their own namespace.
 */
export function normalizeRulePaths(call: ToolCallInfo, workspaceRoot?: string): ToolCallInfo {
  if (!workspaceRoot) return call;
  const api = pathApi(workspaceRoot);
  const root = api.resolve(workspaceRoot);
  const args = { ...call.args };
  for (const key of PATH_ARGUMENT_KEYS) {
    const value = args[key];
    if (typeof value !== "string" || value.length === 0) continue;
    const target = api.resolve(root, value.replaceAll("\\", "/"));
    const relative = api.relative(root, target);
    const contained = relative === "" || (
      relative !== ".." &&
      !relative.startsWith(`..${api.sep}`) &&
      !api.isAbsolute(relative)
    );
    args[key] = contained
      ? relative === "" ? "." : relative.split(api.sep).join("/")
      : target.split(api.sep).join("/");
  }
  return { ...call, args };
}
