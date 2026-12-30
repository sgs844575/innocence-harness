import type { AutomationCandidate, AutomationCandidateService } from "@innocenceharness/harness-ai-runtime";
import type { ProviderModel } from "@innocenceharness/harness-providers";
import type { StoredAutomationCandidate } from "./candidate";

export interface AutomationTarget {
  sessionId: string;
  sessionCreatedAt: number;
  routeId: string;
  taskId: string;
  workspaceId: string;
}

export interface AutomationRun {
  /** 与本次助手消息共用编号，无需另存回复或错误详情。 */
  id: string;
  definitionUpdatedAt: number;
  trigger: "manual" | "schedule" | "idle";
  target: AutomationTarget;
  reservedAt: number;
  startedAt?: number;
  endedAt?: number;
  status: "reserved" | "running" | "completed" | "failed" | "cancelled" | "interrupted" | "unknown";
}

export interface AutomationSaveOptions {
  expectedUpdatedAt?: number;
  enabled?: boolean;
  /** 显式 null 清除上限，省略时沿用。 */
  maxRuns?: number | null;
  independent?: boolean;
}

export interface AutomationExecution {
  id: string;
  target: AutomationTarget;
  /** 仅在真实出队后、写入提示之前调用，登记失败必须停止。 */
  start(): void;
  /** 注册本轮的一次通知，只在完成终态已经持久化后发送。 */
  afterCommit?(send: () => void): void;
}

/** Pacing window for loop definitions; omitted bounds fall back to dispatcher defaults. */
export interface AutomationLoopPacing {
  minMs?: number;
  maxMs?: number;
}

/** Optional loop payload: a checklist-driven turn dispatched on the schedule cadence. */
export interface AutomationLoopPayload {
  loopFile: string;
  pacing?: AutomationLoopPacing;
}

/** Result of one controlled dispatch; `productive: false` signals an idle turn. */
export interface DispatchOutcome {
  productive?: boolean;
  /** 所有受控执行都返回实际终态，独立于循环步频的产出信号。 */
  status?: "completed" | "failed" | "cancelled";
}

export interface AutomationDefinition {
  id: string;
  name: string;
  candidate: StoredAutomationCandidate;
  /** Host session identity supplied when the definition is confirmed. */
  targetSessionId?: string;
  target?: AutomationTarget;
  independent?: boolean;
  maxRuns?: number;
  runCount?: number;
  history?: AutomationRun[];
  /** Optional loop payload; absent means plain schedule/idle semantics. */
  loop?: AutomationLoopPayload;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AutomationStore {
  list(): AutomationDefinition[];
  save(definition: AutomationDefinition): void;
  remove(id: string): boolean;
}

export interface AutomationDispatchRequest {
  automationId: string;
  execution?: AutomationExecution;
  candidate: StoredAutomationCandidate;
  trigger: "manual" | "schedule" | "idle";
  runOnce?: true;
  sessionId: string;
  taskId?: string;
  routeId: string;
  signal: AbortSignal;
  timeoutMs: number;
}

export interface AutomationDispatchPort {
  /** Returning a `DispatchOutcome` enables dispatcher dynamic pacing; `void` keeps intervals fixed. */
  dispatch(request: AutomationDispatchRequest): Promise<DispatchOutcome | void>;
}

export interface AutomationServiceOptions {
  candidateService: AutomationCandidateService;
  candidateModel: ProviderModel | (() => Promise<ProviderModel>);
  store: AutomationStore;
  dispatch: AutomationDispatchPort;
  timeoutMs?: number;
  id?: () => string;
  now?: () => number;
  resolveTarget?(sessionId: string): AutomationTarget;
  /** 在预留和实际开始前分别核实外部限制。拒绝预留时不新增历史或消耗次数。 */
  checkRun?(automationId: string, createdAt: number, sessionId: string, trigger: AutomationRun["trigger"]): void;
  /** 排队、开始或终态已持久化。 */
  changed?(id: string): void;
}

export interface AutomationService {
  generateCandidate(prompt: string, signal?: AbortSignal): Promise<AutomationCandidate>;
  confirmCandidate(
    candidate: unknown, name: string, targetSessionId?: string, options?: AutomationSaveOptions,
  ): Promise<AutomationDefinition>;
  updateDefinition(
    id: string,
    candidate: unknown,
    name: string,
    targetSessionId: string | undefined,
    enabled: boolean,
    options?: AutomationSaveOptions,
  ): Promise<AutomationDefinition>;
  setEnabled(id: string, enabled: boolean, expectedUpdatedAt?: number): Promise<AutomationDefinition>;
  deleteDefinition(id: string, expectedUpdatedAt?: number): boolean;
  list(): AutomationDefinition[];
  /** 取消并等待本服务当前的手动及自动触发，供宿主停机清理。 */
  cancelPending?(): Promise<void>;
  trigger(id: string, input: {
    trigger: "manual" | "schedule" | "idle";
    expectedUpdatedAt?: number;
    /** 仅手动入口可请求一次实际执行的终态。 */
    runOnce?: true;
    sessionId: string;
    taskId?: string;
    routeId: string;
    signal?: AbortSignal;
  }): Promise<DispatchOutcome | void>;
}
