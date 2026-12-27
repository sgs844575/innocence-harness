import type {
  AskDecision,
  AskResponse,
  PermissionMode,
  PermissionOrigin,
  PermissionRequest,
  PermissionResource,
  PolicyRule,
  ToolSideEffect,
} from "./policy";
import {
  normalizePrecheck,
  type PermissionClassificationInput,
  type PermissionClassifier,
  type PermissionDenialNote,
  type PermissionPrecheck,
} from "./classifier";
import { normalizeRulePaths } from "./path-normalize";

/** 拒绝环上限：分类器可见的最近拒绝条数（FIFO，防无界增长）。 */
export const RECENT_DENIALS_LIMIT = 8;

function abortError(): Error {
  const error = new Error("Permission request aborted");
  error.name = "AbortError";
  return error;
}

/** Rejects promptly on abort while keeping the original answer handled. */
function awaitWithSignal<T>(promise: Promise<T> | T, signal?: AbortSignal): Promise<T> {
  if (!signal) return Promise.resolve(promise);
  const pending = Promise.resolve(promise);
  if (signal.aborted) {
    void pending.catch(() => {});
    return Promise.reject(abortError());
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export interface PermissionResolution {
  decision: "allow" | "deny";
  /** Which pipeline stage produced the decision (for events/debugging). */
  via:
    | "fullMode"
    | "denyRule"
    | "planMode"
    | "planReadOnly"
    | "allowRule"
    | "autoMode"
    | "sessionGrant"
    | "classifier"
    | "ask"
    | "validateResource";
  reason: string;
  /** Stable pipeline-stage code for consumers that need a non-localized reason. */
  reasonCode?: string;
  /** Explicit rule/grant provenance; omitted when unknown. */
  source?: "project" | "session" | "plugin";
  /** Present only when the request carried a known origin. */
  origin?: PermissionOrigin;
  /** Transient precheck metadata for receipts and escalation display; never persisted. */
  precheck?: PermissionPrecheck;
}

/** Detailed loop-only result; the note never enters the durable resolution. */
export interface PermissionResolveResult {
  resolution: PermissionResolution;
  denialNote?: string;
}

export interface PermissionDecider {
  ask(request: PermissionRequest, signal?: AbortSignal): Promise<AskResponse | AskDecision>;
}

/** Hard, host-injected resource validation (e.g. blocked URLs/dirs). Throwing rejects the call. */
export type ResourceValidator = (resource: PermissionResource) => void | Promise<void>;

/** One audit record per resolution — carries the persisted request only. */
export interface PermissionAuditEntry {
  mode: PermissionMode;
  request: PermissionRequest;
  resolution: PermissionResolution;
  tool: { readOnly: boolean; sideEffect: ToolSideEffect };
}

export type PermissionAuditor = (entry: PermissionAuditEntry) => void;

export interface PermissionEngineOptions {
  mode: PermissionMode;
  decider: PermissionDecider;
  /** Used to normalize absolute paths in args to workspace-relative form. */
  workspaceRoot?: string;
  /** Hard resource validation; runs in EVERY mode (full only skips asking). */
  validateResource?: ResourceValidator;
  /** Audit sink; invoked once per resolution with the persisted request. */
  audit?: PermissionAuditor;
  /**
   * Optional ask-boundary evaluation round (S3). Runs only when the static
   * pipeline would ask; see {@link PermissionClassifier} for the contract.
   * Absent = unchanged behavior (every boundary ask goes to the human).
   */
  classifier?: PermissionClassifier;
}

/**
 * Grant key: tool name + canonical resource joined with NUL separators.
 * Session grants therefore never bleed across actions, kinds or scopes.
 */
export function resourceGrantKey(toolName: string, resource: PermissionResource): string {
  return `${toolName}\u0000${resource.action}\u0000${resource.kind}\u0000${resource.scope}`;
}

/**
 * Pipeline (short-circuit; validateResource is the only fail-closed hard gate):
 *   0. validateResource      -> throw = reject（全模式硬校验，fail-closed）
 *   1. full mode             -> ALLOW（完全访问：短路在 deny 规则之前，
 *                                full 模式下 deny 规则不生效，仅跳过询问）
 *   2. any deny rule         -> DENY（仅非 full 模式会执行到这一步）
 *   3. plan mode (未批准)    -> readOnly ? ALLOW : DENY
 *                                （approvePlan() 后跳过本短路，
 *                                  写操作落回 4-8 常规管线；
 *                                  kind plan 资源=批准通道本身，恒跳过本短路）
 *   4. any allow rule        -> ALLOW（plan 档的 plan 类呈报跳过）
 *   5. auto mode             -> ALLOW
 *   6. session grant (resource key) -> ALLOW（plan 类资源在任何档位都不查询）
 *   7. classifier            -> ALLOW/DENY（plan 档的 plan 类呈报跳过）
 *   8. ask                   -> ALLOW/DENY（plan 类资源不写 session grant）
 * Every resolution (including full mode) is audited with the persisted request.
 */
export class PermissionEngine {
  private rules: PolicyRule[] = [];
  private sessionGrants = new Set<string>();
  private mode: PermissionMode;
  /** 计划批准态：置位后 plan 档不再短路，写操作回归常规管线。 */
  private planApproved = false;
  private readonly decider: PermissionDecider;
  private readonly workspaceRoot?: string;
  private readonly validateResource?: ResourceValidator;
  private readonly audit?: PermissionAuditor;
  private readonly classifier?: PermissionClassifier;
  /** 最近拒绝环（S3 规避检测上下文）：持久化安全字段，FIFO 有界。 */
  private recentDenials: PermissionDenialNote[] = [];

  constructor(opts: PermissionEngineOptions) {
    this.mode = opts.mode;
    this.decider = opts.decider;
    this.workspaceRoot = opts.workspaceRoot;
    this.validateResource = opts.validateResource;
    this.audit = opts.audit;
    this.classifier = opts.classifier;
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  setMode(mode: PermissionMode): void {
    this.mode = mode;
    // 任何档位切换都复位计划批准态：离开再回 plan 档需重新提交批准。
    this.planApproved = false;
  }

  /**
   * 批准当前计划：仅 plan 档置位，置位后写操作不再被 plan 短路硬拒，
   * 而是落回 allow 规则→auto→sessionGrant→classifier→ask 常规管线。
   * 其他档位调用为无操作，防止跨档误解锁（先在别的档调用再切回 plan
   * 不会携带批准态；任何 setMode 也会复位）。
   */
  approvePlan(): void {
    if (this.mode !== "plan") return;
    this.planApproved = true;
  }

  addRules(rules: readonly PolicyRule[]): void {
    this.rules.push(...rules);
  }

  clearRules(): void {
    this.rules = [];
  }

  grantSession(key: string): void {
    this.sessionGrants.add(key);
  }

  async resolve(
    request: PermissionRequest,
    toolMeta: { readOnly: boolean; sideEffect?: ToolSideEffect },
    signal?: AbortSignal,
  ): Promise<PermissionResolution> {
    return (await this.resolveWithDenialNote(request, toolMeta, signal)).resolution;
  }

  /** Resolves with the human's private denial note kept outside audit/events. */
  async resolveWithDenialNote(
    request: PermissionRequest,
    toolMeta: { readOnly: boolean; sideEffect?: ToolSideEffect },
    signal?: AbortSignal,
  ): Promise<PermissionResolveResult> {
    if (signal?.aborted) throw abortError();
    // Hard validation first, in EVERY mode — full mode only skips asking.
    // A rejection is ALSO audited (decision deny, via validateResource) before
    // rethrowing, so the ledger records every gate decision, not just pipeline
    // stages that ran to completion.
    try {
      await awaitWithSignal(this.validateResource?.(request.resource), signal);
    } catch (err) {
      if (signal?.aborted) throw abortError();
      const reason = err instanceof Error ? err.message : String(err);
      const resolution: PermissionResolution = {
        decision: "deny",
        via: "validateResource",
        reason,
        reasonCode: "validateResource",
        ...(request.origin ? { origin: request.origin } : {}),
      };
      this.audit?.({
        mode: this.mode,
        request,
        resolution,
        tool: { readOnly: toolMeta.readOnly, sideEffect: toolMeta.sideEffect ?? "unknown" },
      });
      this.noteDenial(request, resolution.via, resolution.reason);
      throw err;
    }

    const { resolution, denialNote } = await this.decideWithDenialNote(request, toolMeta, signal);
    this.audit?.({
      mode: this.mode,
      request,
      resolution,
      tool: { readOnly: toolMeta.readOnly, sideEffect: toolMeta.sideEffect ?? "unknown" },
    });
    if (resolution.decision === "deny") {
      this.noteDenial(request, resolution.via, resolution.reason);
    }
    return {
      resolution,
      ...(denialNote !== undefined ? { denialNote } : {}),
    };
  }

  private noteDenial(
    request: PermissionRequest,
    via: PermissionResolution["via"],
    reason: string,
  ): void {
    this.recentDenials.push({
      toolName: request.toolName,
      args: { ...request.args },
      resource: request.resource,
      via,
      reason,
    });
    if (this.recentDenials.length > RECENT_DENIALS_LIMIT) {
      this.recentDenials.splice(0, this.recentDenials.length - RECENT_DENIALS_LIMIT);
    }
  }

  private async decideWithDenialNote(
    request: PermissionRequest,
    toolMeta: { readOnly: boolean; sideEffect?: ToolSideEffect },
    signal?: AbortSignal,
  ): Promise<PermissionResolveResult> {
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
    const normalized = normalizeRulePaths({
      toolName: request.toolName,
      args: request.args,
    }, this.workspaceRoot);
    const isPlanResource = request.resource.kind === "plan";
    const planMustAsk = this.mode === "plan" && isPlanResource;

    // 完全访问：最顶层短路，连项目 deny 规则也放行（UI 明示慎用）。
    if (this.mode === "full") {
      return { resolution: resolution("allow", "fullMode", "完全访问模式") };
    }

    for (const rule of this.rules) {
      if (rule.match(normalized) === "deny") {
        return { resolution: resolution("deny", "denyRule", `${rule.name} 命中拒绝规则`, rule.source) };
      }
    }

    // 计划提交资源（kind === "plan"）是批准通道本身：plan 档内跳过整个
    // plan 短路（既不 planReadOnly 放行也不 planMode 硬拒），并直达询问；
    // 允许规则、会话授权与分类器均不参与，deny 规则仍在其前。
    // 用户在权限卡上的回答只批准当前计划，不写会话授权。
    if (
      this.mode === "plan" &&
      !this.planApproved &&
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
      for (const rule of this.rules) {
        if (rule.match(normalized) === "allow") {
          return { resolution: resolution("allow", "allowRule", `${rule.name} 命中允许规则`, rule.source) };
        }
      }
    }

    if (this.mode === "auto") {
      return { resolution: resolution("allow", "autoMode", "自动模式") };
    }

    const key = resourceGrantKey(request.toolName, request.resource);
    if (!isPlanResource && this.sessionGrants.has(key)) {
      return {
        resolution: resolution("allow", "sessionGrant", `会话内已允许 ${key.split("\u0000")[3]}`, "session"),
      };
    }

    let precheck: PermissionPrecheck | undefined;
    if (!planMustAsk && this.classifier) {
      const { toolCallId: _toolCallId, invocationId: _invocationId, precheck: _precheck, ...classificationRequest } = request;
      const input: PermissionClassificationInput = {
        request: classificationRequest,
        tool: { readOnly: toolMeta.readOnly, sideEffect: toolMeta.sideEffect ?? "unknown" },
        recentDenials: [...this.recentDenials],
      };
      try {
        if (this.classifier.classifyDetailed) {
          const detailed = await awaitWithSignal(
            signal
              ? this.classifier.classifyDetailed(input, signal)
              : this.classifier.classifyDetailed(input),
            signal,
          );
          precheck = normalizePrecheck(detailed);
        } else {
          const classification = await awaitWithSignal(this.classifier.classify(input), signal);
          if (classification?.decision === "allow" && classification.reason.trim() !== "") {
            return { resolution: resolution("allow", "classifier", classification.reason) };
          }
          if (classification?.decision === "deny" && classification.reason.trim() !== "") {
            return { resolution: resolution("deny", "classifier", classification.reason) };
          }
        }
      } catch (error) {
        if (signal?.aborted || (typeof error === "object" && error !== null && (error as { name?: string }).name === "AbortError")) {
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

    const answer = await awaitWithSignal(
      signal
        ? this.decider.ask(precheck ? { ...request, precheck } : request, signal)
        : this.decider.ask(precheck ? { ...request, precheck } : request),
      signal,
    );
    if (signal?.aborted) throw abortError();
    const decision = typeof answer === "string" ? { response: answer } : answer;
    if (decision.response === "allow") {
      return { resolution: resolution("allow", "ask", "用户本次允许", undefined, precheck) };
    }
    if (decision.response === "allowSession") {
      if (!isPlanResource) this.sessionGrants.add(key);
      return {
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
}
