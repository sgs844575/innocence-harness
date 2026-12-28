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
}

/** 仅接收宿主已校验的定义。表达式不能代替调度间隔。 */
export function canRunOnce(candidate: StoredAutomationCandidate): boolean {
  const trigger = candidate.trigger;
  return (trigger.kind === "manual" || trigger.kind === "schedule" || trigger.kind === "idle")
    && !Object.hasOwn(trigger, "everyMs") && !Object.hasOwn(trigger, "idleForMs");
}

export interface AutomationRunOnceRequest {
  id: string;
  sessionId: string;
  updatedAt: number;
}

export interface AutomationRunOnceResult {
  status: "completed" | "cancelled" | "failed";
  /** 循环任务完成后自动停用成功，供列表同步原定义的持久化状态。 */
  disabledAt?: number;
}

export const AutomationIpcChannels = {
  automationCandidate: "automation:candidate",
  automationConfirm: "automation:confirm",
  automationUpdate: "automation:update",
  automationDelete: "automation:delete",
  automationList: "automation:list",
  automationTrigger: "automation:trigger",
  automationRunOnce: "automation:run-once",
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
  | { op: "setEnabled"; id: string; enabled: boolean }
  | (AutomationConfirmRequest & { op?: undefined; id: string; enabled: boolean });

export interface AutomationApi {
  generateAutomationCandidate(prompt: string): Promise<AutomationCandidate>;
  confirmAutomation(request: AutomationConfirmRequest): Promise<AutomationDefinition>;
  updateAutomation(request: AutomationUpdateRequest): Promise<AutomationDefinition>;
  deleteAutomation(id: string): Promise<boolean>;
  listAutomations(): Promise<AutomationDefinition[]>;
  triggerAutomation(request: AutomationTriggerRequest): Promise<void>;
  runAutomationOnce(request: AutomationRunOnceRequest): Promise<AutomationRunOnceResult>;
}
