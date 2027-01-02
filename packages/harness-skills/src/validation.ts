import { isSkillInvocable, parseSkillFrontmatter } from "./skill-markdown";

export type SkillDiagnosticCode =
  | "frontmatter-unparseable" | "name-missing" | "description-missing"   // severity "error" → not loadable
  | "name-not-standard" | "name-too-long" | "description-too-long"
  | "directory-name-mismatch" | "invocation-unmatchable"
  | "compatibility-invalid" | "allowed-tools-invalid";                    // severity "advice" → still loads

export interface SkillDiagnostic {
  code: SkillDiagnosticCode;
  field: "frontmatter" | "name" | "description" | "compatibility" | "allowed-tools";
  severity: "error" | "advice";
  length?: number;   // code points, only for *-too-long
  limit?: number;    // 64 (name) | 1024 (description)
}

export interface SkillFileFacts {
  name?: string; description?: string;
  compatibility?: string;      // only when present AND a string
  allowedTools?: string[];     // only when present AND parseable
  invocable: boolean;          // 与 SKILL_INVOCATION_RE 使用同一名称字符类
}

export function validateSkillFile(input: {
  raw: string | null;          // null = unreadable file
  entryName: string;           // directory name or file basename (no extension)
  kind: "directory" | "file" | "command";
}): { facts: SkillFileFacts; diagnostics: SkillDiagnostic[]; loadable: boolean } {
  const diagnostics: SkillDiagnostic[] = [];
  const facts: SkillFileFacts = { invocable: false };
  const frontmatter = input.raw === null ? null : parseSkillFrontmatter(input.raw);
  if (!frontmatter || "failure" in frontmatter) {
    diagnostics.push({ code: "frontmatter-unparseable", field: "frontmatter", severity: "error" });
    return { facts, diagnostics, loadable: false };
  }

  const meta = frontmatter.meta;
  const nameValue = meta.name;
  const name = typeof nameValue === "string" ? nameValue.trim() : undefined;
  if (!name) {
    diagnostics.push({ code: "name-missing", field: "name", severity: "error" });
  } else {
    facts.name = name;
    facts.invocable = isSkillInvocable(name);
    if (!/^[a-z0-9-]+$/.test(name)) {
      diagnostics.push({ code: "name-not-standard", field: "name", severity: "advice" });
    }
    const length = [...name].length;
    if (length > 64) {
      diagnostics.push({ code: "name-too-long", field: "name", severity: "advice", length, limit: 64 });
    }
    if (!facts.invocable) {
      diagnostics.push({ code: "invocation-unmatchable", field: "name", severity: "advice" });
    }
    if (input.kind === "directory" && name !== input.entryName) {
      diagnostics.push({ code: "directory-name-mismatch", field: "name", severity: "advice" });
    }
  }

  const descriptionValue = meta.description;
  const description = typeof descriptionValue === "string" ? descriptionValue.trim() : undefined;
  if (!description) {
    diagnostics.push({ code: "description-missing", field: "description", severity: "error" });
  } else {
    facts.description = description;
    const length = [...description].length;
    if (length > 1024) {
      diagnostics.push({ code: "description-too-long", field: "description", severity: "advice", length, limit: 1024 });
    }
  }

  if (Object.hasOwn(meta, "compatibility")) {
    if (typeof meta.compatibility === "string") facts.compatibility = meta.compatibility;
    else diagnostics.push({ code: "compatibility-invalid", field: "compatibility", severity: "advice" });
  }

  if (Object.hasOwn(meta, "allowed-tools")) {
    const allowed = meta["allowed-tools"];
    if (typeof allowed === "string") {
      facts.allowedTools = allowed.split(",").map((tool) => tool.trim()).filter(Boolean);
    } else if (Array.isArray(allowed) && allowed.every((tool) => typeof tool === "string")) {
      facts.allowedTools = allowed.map((tool) => tool.trim()).filter(Boolean);
    } else {
      diagnostics.push({ code: "allowed-tools-invalid", field: "allowed-tools", severity: "advice" });
    }
  }

  return { facts, diagnostics, loadable: Boolean(name && description) };
}

export type ToolAvailability = "available" | "missing" | "unverified";
export interface ToolEnvironmentFacts {
  knownTools: readonly string[];       // built-in tool names active in the target environment
  declaredServices: readonly string[]; // declared MCP server names — declarations only, never connected
}
export function classifySkillTools(tools: readonly string[], facts: ToolEnvironmentFacts):
  { name: string; availability: ToolAvailability }[] {
  const knownTools = new Set(facts.knownTools);
  const declaredServices = new Set(facts.declaredServices);
  return tools.map((name) => {
    if (knownTools.has(name)) return { name, availability: "available" };
    const slash = /^\s*([^/\s]+)\s*\/\s*([^/\s]+)\s*$/.exec(name);
    const service = slash?.[1] ?? /^mcp__(.+?)__(.+)$/.exec(name)?.[1];
    return { name, availability: service !== undefined && declaredServices.has(service) ? "unverified" : "missing" };
  });
}

export type SkillResolutionState = "active" | "shadowed" | "disabled" | "blocked" | "unimported";
export interface SkillLayerEntry {
  id: string;                  // stable row id: `${source}:${relativeFile}`
  name: string; description: string;
  source: "project" | "user" | "file" | "command" | "plugin" | "external" | "builtin";
  pluginId?: string;
  /** 既有启停/删除 IPC 接受的受管目录 ID；仅直接、非符号链接的 project/user 子目录条目存在。 */
  managedId?: string;
  file: string;                // display path relative to its root (never absolute in DTOs)
  enabled: boolean; loadable: boolean;
  diagnostics: SkillDiagnostic[];
  compatibility?: string;
  allowedTools?: { name: string; availability: ToolAvailability }[];
}
export interface ResolvedSkillRow extends SkillLayerEntry {
  state: SkillResolutionState;
  shadowedBy?: string;         // id of the winning row
}
/** Layers in registration-priority order; first enabled+loadable row per name wins. */
export function resolveSkillPriority(layers: readonly (readonly SkillLayerEntry[])[]): ResolvedSkillRow[] {
  const winners = new Map<string, string>();
  const resolved: ResolvedSkillRow[] = [];
  for (const layer of layers) {
    for (const entry of layer) {
      const winner = winners.get(entry.name);
      const row: ResolvedSkillRow = { ...entry, state: "unimported" };
      if (!entry.enabled) row.state = "disabled";
      else if (!entry.loadable) row.state = "blocked";
      else if (winner) {
        row.state = "shadowed";
        row.shadowedBy = winner;
      } else {
        row.state = "active";
        winners.set(entry.name, entry.id);
      }
      resolved.push(row);
    }
  }
  return resolved;
}
