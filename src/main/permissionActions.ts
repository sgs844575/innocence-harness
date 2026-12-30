import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import type {
  ChatPermissionEvent, PermissionChoice, PermissionFailure, PermissionResponseOptions,
  PermissionResult, PermissionRuleKind, PermissionRuleList, PermissionRulePreview, PermissionSource,
} from "../shared/ipc";
import { resolveWorkspaceTarget } from "@innocenceharness/harness-permissions";
import { isSafeRelativePath } from "@innocenceharness/secure-storage-node";
import { isPermissionResponseOptions } from "../shared/permissionRulesIpc";
import { ProjectRuleError, readProjectRules, updateProjectRule, type RuleSnapshot } from "./projectRuleStore";

interface Preview {
  root: string;
  version: string;
  kind: PermissionRuleKind;
  spec: string;
  token: string;
}

export type SavePermissionRule = (current: () => boolean) => Promise<PermissionResult>;

export interface PendingPermission {
  sessionId: string;
  event: ChatPermissionEvent;
  workspaceRoot?: string;
  finish(choice: PermissionChoice, note?: string, receipt?: PermissionSource): void;
  decide?(choice: PermissionChoice, note: string | undefined, receipt: PermissionSource, save?: SavePermissionRule): Promise<PermissionResult>;
  preview?: Preview;
  previewId?: string;
  saving?: boolean;
}
export type PendingPermissionRegistry = Map<string, PendingPermission>;

function unavailable(reasonCode: PermissionFailure["reasonCode"]): PermissionFailure {
  return { ok: false, reasonCode };
}

function failure(error: unknown, fallback: "readFailed" | "writeFailed"): PermissionFailure {
  return unavailable(error instanceof ProjectRuleError ? error.code : fallback);
}

function describeProject(root: string) {
  return { project: path.basename(root) || root, file: ".innocence/config.json" };
}

// 只把宿主能精确表达的单文件操作转换成规则，保留原有的读取与匹配语法。
export function ruleTarget(event: ChatPermissionEvent, root?: string, workspaceRoot?: string) {
  const { resource, args, toolName } = event;
  if (resource.kind === "plan") return unavailable("planKind");
  if (!root || !path.isAbsolute(root) || !workspaceRoot || !path.isAbsolute(workspaceRoot) ||
      resolveWorkspaceTarget(root, workspaceRoot)?.relative !== ".") {
    return unavailable("noWorkspace");
  }
  const action = toolName === "Read" ? "read" : toolName === "Write" || toolName === "Edit" ? "write" : null;
  const target = resource.scope;
  if (!action || resource.action !== action || resource.kind !== "path" || typeof args.path !== "string"
    || typeof args.command === "string" || !target || target.trim() !== target || !isSafeRelativePath(target)
    || /[:*?\[\]{}()\u0000-\u001f\u007f]/.test(target)
    || resolveWorkspaceTarget(root, args.path)?.relative !== target) {
    return unavailable("ambiguous");
  }
  return { ok: true as const, root, path: target, spec: `${toolName}(${target})` };
}

// 预览与确认都检查每一层。只有新建文件的写入可以缺少目标或父目录。
async function singleFile(root: string, relative: string, tool: string): Promise<boolean> {
  const segments = relative.split("/");
  let current = root;
  try {
    for (const [index, segment] of segments.entries()) {
      current = path.join(current, segment);
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) return false;
      if (index === segments.length - 1) return stat.isFile();
      if (!stat.isDirectory()) return false;
    }
  } catch (error) {
    return tool === "Write" && (error as NodeJS.ErrnoException).code === "ENOENT";
  }
  return false;
}

function decisionReceipt(choice: PermissionChoice, plan: boolean, saved: boolean, note?: string): PermissionSource {
  if (choice === "allowSession") return "allowedSession";
  if (choice === "allow") {
    if (plan) return "planApproved";
    return saved ? "savedAllow" : "allowOnce";
  }
  if (saved) return note ? "savedDenyNote" : "savedDeny";
  return note ? "deniedNote" : "denied";
}

export function createPermissionActions(
  pending: PendingPermissionRegistry,
  rootFor: (sessionId: string) => string | undefined,
  publish: (root: string, snapshot: RuleSnapshot) => void,
) {
  // 撤销凭据绑定会话、根、整个文件版本和具体行。无需保留已关闭清单的副本。
  const key = randomBytes(32);
  function entries(sessionId: string, root: string, snapshot: RuleSnapshot) {
    return (["allow", "deny"] as const).flatMap((kind) => snapshot[kind].map((spec, index) => {
      const token = createHmac("sha256", key)
        .update(JSON.stringify([sessionId, root, snapshot.version, kind, index, spec])).digest("hex");
      return { token, kind, spec, index };
    }));
  }

  function target(ask: PendingPermission) {
    return ruleTarget(ask.event, rootFor(ask.sessionId), ask.workspaceRoot);
  }

  async function preview(requestId: string, kind: PermissionRuleKind): Promise<PermissionRulePreview> {
    const ask = pending.get(requestId);
    if (!ask) return unavailable("expired");
    if (ask.saving) return unavailable("stale");
    const token = randomUUID();
    ask.preview = undefined;
    ask.previewId = token;
    const scope = target(ask);
    if (!scope.ok) return scope;
    try {
      if (!await singleFile(scope.root, scope.path, ask.event.toolName)) return unavailable("ambiguous");
      const { version } = await readProjectRules(scope.root);
      if (pending.get(requestId) !== ask) return unavailable("expired");
      if (ask.previewId !== token || scope.root !== rootFor(ask.sessionId)) return unavailable("stale");
      ask.preview = { token, version, kind, root: scope.root, spec: scope.spec };
      return { ok: true, token, kind, spec: scope.spec, path: scope.path, ...describeProject(scope.root) };
    } catch (error) {
      return failure(error, "readFailed");
    }
  }

  async function respond(requestId: string, choice: PermissionChoice, options?: PermissionResponseOptions): Promise<PermissionResult> {
    const ask = pending.get(requestId);
    if (!ask) return unavailable("expired");
    if (ask.saving) return unavailable("stale");
    if (choice !== "allow" && choice !== "allowSession" && choice !== "deny") return unavailable("invalid");
    if (!isPermissionResponseOptions(choice, options)) return unavailable("invalid");
    const { resource, args } = ask.event;
    if (resource.kind === "plan") {
      if (choice === "allowSession" || options?.save) return unavailable("planKind");
      if (choice === "allow" && (typeof args.plan !== "string" || !args.plan.trim())) return unavailable("invalid");
    }
    let save: SavePermissionRule | undefined;
    if (options?.save) {
      const saved = ask.preview;
      const scope = target(ask);
      if (!saved || !scope.ok || saved.token !== options.save.token || saved.kind !== choice
        || saved.root !== scope.root || saved.spec !== scope.spec) return unavailable("stale");
      save = async (current) => {
        try {
          if (!await singleFile(scope.root, scope.path, ask.event.toolName)) return unavailable("stale");
          const snapshot = await updateProjectRule(saved.root, saved.version,
            { op: "add", kind: saved.kind, spec: saved.spec },
            () => current() && rootFor(ask.sessionId) === saved.root);
          publish(saved.root, snapshot);
          return { ok: true };
        } catch (error) {
          return failure(error, "writeFailed");
        }
      };
    }
    const note = options?.note?.trim() ? options.note : undefined;
    const receipt = decisionReceipt(choice, resource.kind === "plan", !!save, note);
    if (ask.decide) return ask.decide(choice, note, receipt, save);

    if (save) {
      ask.saving = true;
      try {
        const result = await save(() => pending.get(requestId) === ask);
        if (!result.ok) return result;
      } finally {
        ask.saving = false;
      }
    }
    if (pending.get(requestId) !== ask) return unavailable("expired");
    ask.finish(choice, note, receipt);
    return { ok: true };
  }

  async function list(sessionId: string): Promise<PermissionRuleList> {
    const root = rootFor(sessionId);
    if (!root || !path.isAbsolute(root)) return unavailable("noWorkspace");
    try {
      const snapshot = await readProjectRules(root);
      if (rootFor(sessionId) !== root) return unavailable("stale");
      const rules = entries(sessionId, root, snapshot).map(({ token, kind, spec }) => ({ token, kind, spec }));
      return { ok: true, ...describeProject(root), rules };
    } catch (error) {
      return failure(error, "readFailed");
    }
  }

  async function revoke(sessionId: string, token: string): Promise<PermissionResult> {
    const root = rootFor(sessionId);
    if (!root || !path.isAbsolute(root)) return unavailable("noWorkspace");
    try {
      const current = await readProjectRules(root);
      const entry = entries(sessionId, root, current).find((row) => row.token === token);
      if (!entry) return unavailable("stale");
      const next = await updateProjectRule(root, current.version,
        { op: "remove", kind: entry.kind, index: entry.index, spec: entry.spec }, () => rootFor(sessionId) === root);
      publish(root, next);
      return { ok: true };
    } catch (error) {
      return failure(error, "writeFailed");
    }
  }

  function listPending(sessionId: string): ChatPermissionEvent[] {
    return [...pending.values()].filter((ask) => ask.sessionId === sessionId).map((ask) => ask.event);
  }

  return { preview, respond, list, revoke, listPending };
}
