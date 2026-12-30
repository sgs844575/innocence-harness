import fs from "node:fs/promises";
import path from "node:path";
import { matchPlainCommandPrefix } from "./command-prefix";
import type { PermissionDecision, PolicyRule, ToolCallInfo } from "./policy";
import { resolveWorkspaceTarget } from "./workspace-path";
import { globToRegExp } from "./glob";

/**
 * Project-level permission config (`.innocence/config.json`). Rule specs:
 *   "Read"                 — bare tool name: every call of that tool
 *   "Bash(npm test)"       — command tools: pattern tokens prefix-match the
 *                            tokens of the complete command (the full command
 *                            string persists verbatim); "*" matches any
 *                            single token
 *   "Edit(src/**)"         — path tools: workspace-relative glob on args.path
 *
 * Rules are matched against the tool's complete args, so command specs
 * prefix-match the full command (`npm test -- -u`
 * persists and matches as "npm test" plus its extra tokens) and path specs
 * keep working because paths stay in the persisted copy verbatim.
 */
export interface ProjectPermissionConfig {
  allow?: string[];
  deny?: string[];
}

// 仅已知文件工具按路径 glob 解释；其他带参工具仍可能是命令，不能提前套路径校验。
const PATH_RULE_TOOLS = new Set(["Read", "Write", "Edit", "read_file", "write_file", "edit_file"]);
const PATH_ARGUMENT_KEYS = ["path", "file_path", "filePath", "absolute_path"] as const;

function pathRuleRegex(pattern: string): RegExp {
  const regex = globToRegExp(pattern);
  return process.platform === "win32" ? new RegExp(regex.source, "i") : regex;
}

export function parseRuleSpec(spec: string, kind: "allow" | "deny", workspaceRoot?: string): PolicyRule {
  const trimmed = spec.trim();
  const paren = trimmed.indexOf("(");
  const toolName = (paren === -1 ? trimmed : trimmed.slice(0, paren)).trim();
  const param =
    paren === -1 ? undefined : trimmed.slice(paren + 1, trimmed.lastIndexOf(")"));
  if (!toolName) throw new Error(`invalid permission rule: ${spec}`);
  if (paren !== -1 && (param === undefined || !trimmed.endsWith(")"))) {
    throw new Error(`invalid permission rule: ${spec}`);
  }
  const pathRegex = param !== undefined && PATH_RULE_TOOLS.has(toolName) ? pathRuleRegex(param) : undefined;
  // 旧版曾保存短名的单文件规则。为拒绝项同时保留原规则和核实后的字面路径，不扩展允许项或生成新的通配符。
  const legacy = process.platform === "win32" && workspaceRoot && kind === "deny" && pathRegex &&
    param && /~\d/.test(param) && !/[*?\[\]{}]/.test(param) && !path.isAbsolute(param)
    ? resolveWorkspaceTarget(workspaceRoot, param) : undefined;
  const deniedTarget = legacy?.suppliedRelative ? legacy.relative.toLowerCase() : undefined;

  return {
    name: `${kind}:${trimmed}`,
    match(call: ToolCallInfo): PermissionDecision | "skip" {
      if (call.toolName !== toolName) return "skip";
      if (param === undefined) return kind;

      const path = pickPath(call.args);
      if (pathRegex) {
        const target = path?.replace(/\\/g, "/") ?? "";
        return pathRegex.test(target) || deniedTarget === target.toLowerCase() ? kind : "skip";
      }
      const command = typeof call.args.command === "string" ? call.args.command : undefined;
      if (command !== undefined) {
        if (kind === "allow") return matchPlainCommandPrefix(param, command);
        const patternTokens = param.split(/\s+/).filter(Boolean);
        const cmdTokens = command.trim().split(/\s+/).filter(Boolean);
        // 拒绝规则保持原有 token 前缀语义与优先级。
        if (patternTokens.length > cmdTokens.length) return "skip";
        for (let i = 0; i < patternTokens.length; i++) {
          const p = patternTokens[i];
          const ok = p === "*" ? true : p === cmdTokens[i];
          if (!ok) return "skip";
        }
        return "deny";
      }
      if (path !== undefined) {
        // 未知工具仍保留旧路径规则语义；仅在实际需要时编译 glob。
        return pathRuleRegex(param).test(path.replace(/\\/g, "/")) ? kind : "skip";
      }
      return "skip";
    },
  };
}

export function rulesFromConfig(config: ProjectPermissionConfig, workspaceRoot?: string): PolicyRule[] {
  const rules: PolicyRule[] = [];
  // deny first: the engine evaluates deny rules before allow rules anyway,
  // but listing them first keeps rule order readable in debug output.
  for (const spec of config.deny ?? []) rules.push(parseRuleSpec(spec, "deny", workspaceRoot));
  for (const spec of config.allow ?? []) rules.push(parseRuleSpec(spec, "allow"));
  return rules;
}

function pickPath(args: Record<string, unknown>): string | undefined {
  for (const key of PATH_ARGUMENT_KEYS) {
    const v = args[key];
    if (typeof v === "string") return v;
  }
  return undefined;
}

/** MCP server entry in .innocence/config.json. */
export interface McpServerConfig {
  capability?: "computer";
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/** Full .innocence/config.json shape. */
export interface InnocenceConfig {
  permissions?: ProjectPermissionConfig;
  mcpServers?: Record<string, McpServerConfig>;
}

/** Loads <root>/.innocence/config.json; missing/corrupt file -> empty config. */
export async function loadInnocenceConfig(root: string): Promise<InnocenceConfig> {
  try {
    const raw = await fs.readFile(
      path.join(root, ".innocence", "config.json"),
      "utf8",
    );
    const parsed = JSON.parse(raw) as InnocenceConfig;
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}
