export type AutomationCandidate = {
  trigger:
    | { kind: "schedule"; expression: string; everyMs: number }
    | { kind: "idle"; expression: string; idleForMs: number }
    | { kind: "manual"; expression: string };
  actions: { kind: "run-command" | "notify" | "review"; command: string }[];
  constraints: string[];
  reviewSummary: string;
};

export type StoredAutomationCandidate = AutomationCandidate | {
  trigger: { kind: "schedule" | "idle" | "manual"; expression: string };
  actions: { kind: "run-command" | "notify" | "review"; command: string }[];
  constraints: string[];
  reviewSummary: string;
};

export interface AutomationDefinition {
  id: string;
  name: string;
  candidate: StoredAutomationCandidate;
  targetSessionId?: string;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
  independent?: boolean;
  maxRuns?: number;
  runCount?: number;
  latestRun?: AutomationRunView;
  targetUnavailable?: boolean;
  loop?: { loopFile: string; pacing?: { minMs?: number; maxMs?: number } };
}

/** 仅接收宿主已校验的定义。表达式不能代替调度间隔。 */
export function canRunOnce(candidate: StoredAutomationCandidate): boolean {
  const trigger = candidate.trigger;
  return (trigger.kind === "manual" || trigger.kind === "schedule" || trigger.kind === "idle")
    && !Object.hasOwn(trigger, "everyMs") && !Object.hasOwn(trigger, "idleForMs");
}

/** 已核对的目标仅用于展示和比较。运行时仍由宿主从会话重新解析目录。 */
export interface AutomationTargetPreview {
  sessionId: string;
  createdAt: number;
  workspaceRoot: string;
  taskId: string;
  routeId: string;
  workspaceId: string;
}

export interface AutomationRunOnceRequest {
  id: string;
  sessionId: string;
  updatedAt: number;
  /** 用户确认实际执行一次，也适用于有调度间隔的定义。 */
  testRun?: true;
  expectedTarget?: AutomationTargetPreview;
}

export interface AutomationRunOnceResult {
  status: "completed" | "cancelled" | "failed";
  /** 循环任务完成后自动停用成功，供列表同步原定义的持久化状态。 */
  disabledAt?: number;
}

export type AutomationRunStatus = "reserved" | "running" | "completed" | "failed" | "cancelled" | "interrupted" | "unknown";

export interface AutomationRunView {
  id: string;
  sessionId: string;
  trigger: "manual" | "schedule" | "idle";
  status: AutomationRunStatus;
  reservedAt: number;
  startedAt?: number;
  endedAt?: number;
}

/** 定义版本不随运行进度变化。显式 null 表示确认时没有在途运行。 */
export function activeAutomationRunId(item: { latestRun?: Pick<AutomationRunView, "id" | "status"> }): string | null {
  const run = item.latestRun;
  return run?.status === "reserved" || run?.status === "running" ? run.id : null;
}

export type AutomationTargetChoice =
  | { kind: "choose" }
  | { kind: "session"; sessionId: string }
  | { kind: "independent"; sessionId?: string };

export interface AutomationSaveRequest {
  id?: string;
  expectedUpdatedAt?: number;
  expectedActiveRunId?: string | null;
  expectedTarget?: AutomationTargetPreview;
  name: string;
  candidate: StoredAutomationCandidate;
  target: AutomationTargetChoice;
  enabled: boolean;
  maxRuns: number | null;
}

export type AutomationSaveResult =
  | { ok: true; definition: AutomationDefinition }
  | { ok: false; reason: "invalid" | "target" | "stale" | "runChanged" | "unavailable" | "storage" };

/** 产物归属由宿主按原始运行号解析，界面只用当前可见的助手消息编号导航。 */
export type AutomationRunLocation =
  | { kind: "turn"; sessionId: string; messageId: string; turn: number; fileCount: number; partial: boolean;
      changes: "files" | "empty" | "unverified" }
  | { kind: "task"; sessionId: string; taskId: string; routeId: string }
  | { kind: "unavailable"; reason: "missing" | "target" | "notStarted" | "active" | "unverified" };

export const AutomationIpcChannels = {
  automationCandidate: "automation:candidate",
  automationCancelCandidate: "automation:cancel-candidate",
  automationConfirm: "automation:confirm",
  automationUpdate: "automation:update",
  automationDelete: "automation:delete",
  automationList: "automation:list",
  automationTrigger: "automation:trigger",
  automationRunOnce: "automation:run-once",
  automationSave: "automation:save",
  automationHistory: "automation:history",
  automationLocate: "automation:locate",
  automationsChanged: "automation:changed",
  automationDraft: "automation:draft",
  automationCloseRequested: "automation:close-requested",
  automationCloseConfirmed: "automation:close-confirmed",
  automationTarget: "automation:target",
} as const;

export interface AutomationCandidateRequest {
  prompt: string;
}

export interface AutomationConfirmRequest {
  candidate: AutomationCandidate;
  name: string;
  targetSessionId?: string;
}

export interface AutomationTriggerRequest {
  id: string;
  trigger: "manual" | "schedule" | "idle";
  sessionId: string;
  taskId?: string;
  routeId: string;
}

export type AutomationUpdateRequest =
  | { op: "setEnabled"; id: string; enabled: boolean; expectedUpdatedAt?: number; expectedActiveRunId?: string | null }
  | (AutomationConfirmRequest & { op?: undefined; id: string; enabled: boolean; expectedUpdatedAt: number });

export interface AutomationApi {
  getAutomationTarget(sessionId: string): Promise<AutomationTargetPreview>;
  watchAutomationDraft(active: boolean): Promise<void>;
  onAutomationCloseRequested(callback: (requestId: number) => void): () => void;
  confirmAutomationClose(requestId: number): Promise<void>;
  generateAutomationCandidate(prompt: string, generationId?: string): Promise<AutomationCandidate>;
  cancelAutomationCandidate(generationId: string): Promise<void>;
  confirmAutomation(request: AutomationConfirmRequest): Promise<AutomationDefinition>;
  updateAutomation(request: AutomationUpdateRequest): Promise<AutomationDefinition>;
  deleteAutomation(id: string, expectedUpdatedAt?: number, expectedActiveRunId?: string | null): Promise<boolean>;
  listAutomations(): Promise<AutomationDefinition[]>;
  triggerAutomation(request: AutomationTriggerRequest): Promise<void>;
  runAutomationOnce(request: AutomationRunOnceRequest): Promise<AutomationRunOnceResult>;
  saveAutomation(request: AutomationSaveRequest): Promise<AutomationSaveResult>;
  automationHistory(id: string): Promise<AutomationRunView[]>;
  locateAutomationRun(id: string, runId: string): Promise<AutomationRunLocation>;
  onAutomationsChanged(callback: (id: string) => void): () => void;
}
