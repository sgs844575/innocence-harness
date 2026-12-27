import { parseRuleSpec, type ProjectPermissionConfig } from "@innocenceharness/harness-permissions";

import {
  canonicalProjectRoot,
  commitProjectRuleFile,
  contentVersion,
  prepareProjectRuleFile,
  ProjectRuleFileError,
  readProjectRuleFile,
  verifyProjectRuleVersion,
} from "./projectRuleFile";

export type RuleSnapshot = {
  version: string;
  allow: string[];
  deny: string[];
};

export type ProjectRuleChange = {
  op: "add" | "remove";
  kind: "allow" | "deny";
  spec: string;
  index?: number;
};

export type ProjectRuleErrorCode = "configInvalid" | "readFailed" | "writeFailed" | "stale" | "expired";

export class ProjectRuleError extends Error {
  constructor(
    readonly code: ProjectRuleErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ProjectRuleError";
  }
}

export async function readProjectRules(root: string): Promise<RuleSnapshot> {
  try {
    const state = await readProjectRuleFile(root);
    const rules = state.kind === "missing" ? { allow: [], deny: [] } : state.content.rules;
    return snapshot(rules, contentVersion(state.kind === "missing" ? null : state.content.raw));
  } catch (error) {
    throw asStoreError(error);
  }
}

export async function updateProjectRule(
  root: string,
  version: string,
  change: ProjectRuleChange,
  active: () => boolean,
): Promise<RuleSnapshot> {
  try {
    assertChange(change);
    if (!active()) throw expired();
    const canonicalRoot = await canonicalProjectRoot(root);
    if (!active()) throw expired();
    return await serialized(canonicalRoot, async () => {
      if (!active()) throw expired();
      const state = await readProjectRuleFile(canonicalRoot);
      if (!active()) throw expired();
      if (contentVersion(state.kind === "missing" ? null : state.content.raw) !== version) throw stale();
      if (!active()) throw expired();
      const original = state.kind === "missing" ? { allow: [], deny: [] } : state.content.rules;
      const rules = applyChange(original, change);
      if (change.op === "add" && rules[change.kind].length === original[change.kind].length) {
        verifyProjectRuleVersion(state, version);
        if (!active()) throw expired();
        return snapshot(original, version);
      }
      const config = state.kind === "missing" ? {} : configForWrite(state.content.raw);
      const permissions = { ...(config.permissions as Record<string, unknown> | undefined), [change.kind]: rules[change.kind] };
      const serialized = `${JSON.stringify({ ...config, permissions }, null, 2)}\n`;
      const context = await prepareProjectRuleFile(state, serialized, state.kind === "present" ? state.content.mode & 0o777 : null);
      await commitProjectRuleFile(context, version, active);
      return snapshot(rules, contentVersion(serialized));
    });
  } catch (error) {
    throw asStoreError(error);
  }
}

/** 只在写回已校验的配置时使用数字原文，避免舍入、溢出或改变指数写法。 */
function configForWrite(raw: string): Record<string, unknown> {
  const { rawJSON } = JSON as typeof JSON & { rawJSON?: (source: string) => unknown };
  return JSON.parse(raw, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value !== "number") return value;
    if (!context?.source || typeof rawJSON !== "function") {
      throw new ProjectRuleError("writeFailed", "Unable to preserve numeric values in the project configuration.");
    }
    return rawJSON(context.source);
  });
}

function snapshot(rules: ProjectPermissionConfig & { allow: string[]; deny: string[] }, version: string): RuleSnapshot {
  return { version, allow: [...rules.allow], deny: [...rules.deny] };
}

function applyChange(
  original: ProjectPermissionConfig & { allow: string[]; deny: string[] },
  change: ProjectRuleChange,
): ProjectPermissionConfig & { allow: string[]; deny: string[] } {
  const rules = { allow: [...original.allow], deny: [...original.deny] };
  if (change.op === "add") {
    try {
      parseRuleSpec(change.spec, change.kind);
    } catch (error) {
      throw new ProjectRuleError("configInvalid", "The permission rule is invalid.", { cause: error });
    }
    if (rules[change.kind].includes(change.spec)) return rules;
    rules[change.kind].push(change.spec);
    return rules;
  }

  if (!Number.isInteger(change.index) || change.index! < 0 || change.index! >= rules[change.kind].length || rules[change.kind][change.index!] !== change.spec) {
    throw new ProjectRuleError("configInvalid", "The permission rule no longer exists at the requested index.");
  }
  rules[change.kind].splice(change.index!, 1);
  return rules;
}

function assertChange(change: ProjectRuleChange): void {
  if (!change || !["add", "remove"].includes(change.op) || !["allow", "deny"].includes(change.kind) || typeof change.spec !== "string") {
    throw new ProjectRuleError("configInvalid", "The project rule change is invalid.");
  }
}

function stale(): ProjectRuleError {
  return new ProjectRuleError("stale", "The project configuration version is no longer current.");
}

function expired(): ProjectRuleError {
  return new ProjectRuleError("expired", "The project rule request is no longer active.");
}

function asStoreError(error: unknown): ProjectRuleError {
  if (error instanceof ProjectRuleError) return error;
  if (error instanceof ProjectRuleFileError) return new ProjectRuleError(error.code, error.message, { cause: error });
  return new ProjectRuleError("readFailed", "Unable to access the project configuration.", { cause: error });
}

const pending = new Map<string, Promise<unknown>>();

function serialized<T>(root: string, action: () => Promise<T>): Promise<T> {
  const key = process.platform === "win32" ? root.toLowerCase() : root;
  const run = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(action);
  pending.set(key, run);
  void run.finally(() => { if (pending.get(key) === run) pending.delete(key); }).catch(() => {});
  return run;
}
