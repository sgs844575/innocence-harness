import type { PermissionMode, PermissionRequest, PermissionResource, PolicyRule } from "./policy";
import type { PermissionAuditEntry, PermissionDecider, PermissionResolution, PermissionResolveResult } from "./permission";
import { abortError, type PermissionCheck } from "./permission-check";
import {
  normalizePrecheck,
  type PermissionClassificationInput,
  type PermissionClassifier,
  type PermissionDenialNote,
  type PermissionPrecheck,
} from "./classifier";
import { permissionPaths } from "./path-normalize";

/**
 * Grant key: tool name + canonical resource joined with NUL separators.
 * Session grants therefore never bleed across actions, kinds or scopes.
 */
export function resourceGrantKey(toolName: string, resource: PermissionResource): string {
  const key = `${toolName}\u0000${resource.action}\u0000${resource.kind}\u0000${resource.scope}`;
  return resource.resolvedScope ? key + "\u0000" + resource.resolvedScope : key;
}

interface DecisionContext {
  mode: PermissionMode;
  planApproved: boolean;
  workspaceRoot?: string;
  rules: readonly PolicyRule[];
  sessionGrants: ReadonlySet<string>;
  classifier?: PermissionClassifier;
  decider: PermissionDecider;
  recentDenials: readonly PermissionDenialNote[];
}

/** 会话授权只在引擎核对本次判定仍有效后发布。 */
export type PendingDecision = PermissionResolveResult & { grantKey?: string };

export async function decidePermission(
  request: PermissionRequest, toolMeta: PermissionAuditEntry["tool"], check: PermissionCheck,
  { mode, planApproved, workspaceRoot, rules, sessionGrants, classifier, decider, recentDenials }: DecisionContext,
): Promise<PendingDecision> {
  const { signal } = check;
  const resolution = (
    decision: PermissionResolution["decision"],
    via: PermissionResolution["via"],
    reason: string,
    source?: PermissionResolution["source"],
    precheck?: PermissionPrecheck,
  ): PermissionResolution => {
    const reasonCode = via === "ask" && decision === "deny" ? "askDenied" : via;
    return {
      decision,
      via,
      reason,
      reasonCode,
      ...(source ? { source } : {}),
      ...(request.origin ? { origin: request.origin } : {}),
      ...(precheck ? { precheck } : {}),
    };
  };
  const { normalized, denial, mismatch } = permissionPaths(request, workspaceRoot);
  if (mismatch) return { resolution: resolution("deny", "validateResource", "Workspace path could not be verified.") };
  const resolved = request.resource.resolvedScope;
  const linked = resolved ? { ...normalized, args: { ...normalized.args, path: resolved } } : undefined;
  const isPlanResource = request.resource.kind === "plan";
  const planMustAsk = mode === "plan" && isPlanResource;

  // 完全访问：最顶层短路，连项目 deny 规则也放行（UI 明示慎用）。
  if (mode === "full") {
    return { resolution: resolution("allow", "fullMode", "完全访问模式") };
  }

  for (const rule of rules) {
    if (rule.match(normalized) === "deny" || (denial && rule.match(denial) === "deny") ||
        (linked && rule.match(linked) === "deny")) {
      return { resolution: resolution("deny", "denyRule", `${rule.name} 命中拒绝规则`, rule.source) };
    }
  }

  // 计划提交资源（kind === "plan"）是批准通道本身：plan 档内跳过整个
  // plan 短路（既不 planReadOnly 放行也不 planMode 硬拒），并直达询问；
  // 允许规则、会话授权与分类器均不参与，deny 规则仍在其前。
  // 用户在权限卡上的回答只批准当前计划，不写会话授权。
  if (
    mode === "plan" &&
    !planApproved &&
    !isPlanResource
  ) {
    // 计划模式（未批准）= 只读探索自由、写操作硬拒（deny 规则仍优先于本短路）。
    // 批准后（planApproved）不短路：落回 allow 规则→auto→sessionGrant→classifier→ask 常规管线。
    if (toolMeta.readOnly) {
      return { resolution: resolution("allow", "planReadOnly", "计划模式放行只读操作") };
    }
    return {
      resolution: resolution("deny", "planMode", "计划模式下只允许只读操作，请先给出计划再切换模式执行"),
    };
  }

  if (!planMustAsk) {
    for (const rule of rules) {
      if (rule.match(normalized) === "allow" && (!linked || rule.match(linked) === "allow")) {
        return { resolution: resolution("allow", "allowRule", `${rule.name} 命中允许规则`, rule.source) };
      }
    }
  }

  if (mode === "auto") {
    return { resolution: resolution("allow", "autoMode", "自动模式") };
  }

  const key = resourceGrantKey(request.toolName, request.resource);
  if (!isPlanResource && sessionGrants.has(key)) {
    return {
      resolution: resolution("allow", "sessionGrant", `会话内已允许 ${key.split("\u0000")[3]}`, "session"),
    };
  }

  let precheck: PermissionPrecheck | undefined;
  if (!planMustAsk && classifier) {
    const { toolCallId: _toolCallId, invocationId: _invocationId, precheck: _precheck, ...classificationRequest } = request;
    const input: PermissionClassificationInput = {
      request: classificationRequest,
      tool: { ...toolMeta },
      recentDenials: [...recentDenials],
    };
    try {
      if (classifier.classifyDetailed) {
        const detailed = await check.wait(() => signal
          ? classifier.classifyDetailed!(input, signal)
          : classifier.classifyDetailed!(input));
        precheck = normalizePrecheck(detailed);
      } else {
        const classification = await check.wait(() => classifier.classify(input));
        if (classification?.decision === "allow" && classification.reason.trim() !== "") {
          return { resolution: resolution("allow", "classifier", classification.reason) };
        }
        if (classification?.decision === "deny" && classification.reason.trim() !== "") {
          return { resolution: resolution("deny", "classifier", classification.reason) };
        }
      }
    } catch (error) {
      if (check.cancelled || (typeof error === "object" && error !== null && (error as { name?: string }).name === "AbortError")) {
        throw abortError();
      }
      precheck = { decision: "ask", fallback: "error" };
    }
    if (precheck?.decision === "allow") {
      return { resolution: resolution("allow", "classifier", precheck.reason, undefined, precheck) };
    }
    if (precheck?.decision === "deny") {
      return { resolution: resolution("deny", "classifier", precheck.reason, undefined, precheck) };
    }
  }

  const prompt = precheck ? { ...request, precheck } : request;
  const answer = await check.wait(() => signal ? decider.ask(prompt, signal) : decider.ask(prompt));
  check.ensureActive();
  const decision = typeof answer === "string" ? { response: answer } : answer;
  if (decision.response === "allow") {
    return { resolution: resolution("allow", "ask", "用户本次允许", undefined, precheck) };
  }
  if (decision.response === "allowSession") {
    return {
      ...(!isPlanResource && { grantKey: key }),
      resolution: resolution(
        "allow",
        "ask",
        isPlanResource ? "用户本次允许" : `用户允许（会话内 ${key.split("\u0000")[3]}）`,
        undefined,
        precheck,
      ),
    };
  }
  return {
    resolution: resolution("deny", "ask", "用户拒绝", undefined, precheck),
    ...(decision.response === "deny" && typeof decision.note === "string" && decision.note.trim().length > 0
      ? { denialNote: decision.note }
      : {}),
  };
}
