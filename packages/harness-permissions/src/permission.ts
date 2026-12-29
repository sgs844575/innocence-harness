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
import type { PermissionClassifier, PermissionDenialNote, PermissionPrecheck } from "./classifier";
import { abortError, PermissionCheck } from "./permission-check";
import { decidePermission, type PendingDecision } from "./permission-decision";
export { resourceGrantKey } from "./permission-decision";

/** 拒绝环上限：分类器可见的最近拒绝条数（FIFO，防无界增长）。 */
export const RECENT_DENIALS_LIMIT = 8;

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
    | "validateResource"
    | "permissionChanged";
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
export type ResourceValidator = (resource: PermissionResource, signal?: AbortSignal) => void | Promise<void>;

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
  /** 可热更新的会话为异步资源校验、预审和询问提供本次判定专属的中止信号。 */
  liveSettings?: boolean;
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
  private classifier?: PermissionClassifier;
  private readonly liveSettings: boolean;
  private revision = 0;
  private retired = false;
  private readonly pending = new Set<PermissionCheck>();
  /** 最近拒绝环（S3 规避检测上下文）：持久化安全字段，FIFO 有界。 */
  private recentDenials: PermissionDenialNote[] = [];

  constructor(opts: PermissionEngineOptions) {
    this.mode = opts.mode;
    this.decider = opts.decider;
    this.workspaceRoot = opts.workspaceRoot;
    this.validateResource = opts.validateResource;
    this.audit = opts.audit;
    this.classifier = opts.classifier;
    this.liveSettings = opts.liveSettings === true;
  }

  getMode(): PermissionMode {
    return this.mode;
  }

  isPlanApproved(): boolean {
    return this.mode === "plan" && this.planApproved;
  }

  /** 排队的工具在实际执行前复核，避免换档后沿用旧授权。 */
  getRevision(): number {
    return this.revision;
  }

  private invalidate(): void {
    this.revision++;
    // 中止回调可能立即发起新请求。仅撤回变更前已经在等待的这一批。
    for (const check of [...this.pending]) check.cancel();
  }

  /** 已被替换的路由只允许完成原有的退出流程，权限变化时不得借用新档位继续授权。 */
  retire(): void {
    if (this.retired) return;
    this.retired = true;
    this.planApproved = false;
    this.classifier = undefined;
    this.sessionGrants.clear();
    this.invalidate();
  }

  setMode(mode: PermissionMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.planApproved = false;
    this.invalidate();
  }

  setClassifier(next: PermissionClassifier | undefined): void {
    if (this.classifier === next) return;
    this.classifier = next;
    this.invalidate();
  }

  /**
   * 批准当前计划：仅 plan 档置位，置位后写操作不再被 plan 短路硬拒，
   * 而是落回 allow 规则→auto→sessionGrant→classifier→ask 常规管线。
   * 其他档位调用为无操作，防止跨档误解锁（先在别的档调用再切回 plan
   * 不会携带批准态；实际切换档位时复位）。
   */
  approvePlan(): void {
    if (this.retired || this.mode !== "plan") return;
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
    const check = new PermissionCheck(signal, this.liveSettings);
    const mode = this.mode;
    const tool = { readOnly: toolMeta.readOnly, sideEffect: toolMeta.sideEffect ?? "unknown" };
    const denied = (via: "validateResource" | "permissionChanged", reason: string): PermissionResolution => ({
      decision: "deny", via, reason, reasonCode: via, ...(request.origin && { origin: request.origin }),
    });
    this.pending.add(check);
    if (this.retired) check.cancel();
    try {
      let validating = true;
      let result: PendingDecision;
      try {
        // 所有模式均先执行资源硬校验。旧调用方的参数个数和信号身份保持不变。
        await check.wait(() => this.liveSettings
          ? this.validateResource?.(request.resource, check.signal)
          : this.validateResource?.(request.resource));
        check.ensureActive();
        validating = false;
        result = await decidePermission(request, tool, check, {
          mode, planApproved: this.planApproved, rules: this.rules, workspaceRoot: this.workspaceRoot,
          decider: this.decider, classifier: this.classifier,
          sessionGrants: this.sessionGrants, recentDenials: this.recentDenials,
        });
        // 应答刚完成、但本次判定尚未发布时仍可能切档。核对后同步提交会话授权与审计。
        check.ensureActive();
      } catch (error) {
        if (signal?.aborted) throw abortError();
        if (!check.cancelled) {
          if (validating) {
            const reason = error instanceof Error ? error.message : String(error);
            this.record({ mode, tool, request, resolution: denied("validateResource", reason) });
          }
          throw error;
        }
        result = { resolution: denied("permissionChanged", "权限配置已变更，本次操作未获授权") };
      }
      const { resolution, denialNote, grantKey } = result;
      if (grantKey !== undefined) this.sessionGrants.add(grantKey);
      this.record({ mode, tool, request, resolution });
      return { resolution, ...(denialNote !== undefined ? { denialNote } : {}) };
    } finally {
      this.pending.delete(check);
      check.release();
    }
  }

  private record(entry: PermissionAuditEntry): void {
    this.audit?.(entry);
    const { request, resolution } = entry;
    if (resolution.decision !== "deny") return;
    this.recentDenials.push({
      toolName: request.toolName,
      args: { ...request.args },
      resource: request.resource,
      via: resolution.via,
      reason: resolution.reason,
    });
    if (this.recentDenials.length > RECENT_DENIALS_LIMIT) {
      this.recentDenials.splice(0, this.recentDenials.length - RECENT_DENIALS_LIMIT);
    }
  }
}
