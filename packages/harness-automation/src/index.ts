import { isDeepStrictEqual } from "node:util";
import type { AutomationCandidate, AutomationCandidateService } from "@innocenceharness/harness-ai-runtime";
import type { ProviderModel } from "@innocenceharness/harness-providers";
import { isTimed, parseStoredCandidate, requireCurrentCandidate, type StoredAutomationCandidate } from "./candidate";

export { parseStoredCandidate, type StoredAutomationCandidate } from "./candidate";
export { createAutomationDispatcher } from "./dispatcher";
export type {
  AutomationDispatcher,
  AutomationDispatcherOptions,
  AutomaticAutomationTriggerInput,
} from "./dispatcher";

export type { AutomationCandidate } from "@innocenceharness/harness-ai-runtime";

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
  /** 仅单次手动运行返回实际终态，独立于循环步频的产出信号。 */
  status?: "completed" | "failed" | "cancelled";
}

export interface AutomationDefinition {
  id: string;
  name: string;
  candidate: StoredAutomationCandidate;
  /** Host session identity supplied when the definition is confirmed. */
  targetSessionId?: string;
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
}

export interface AutomationService {
  generateCandidate(prompt: string): Promise<AutomationCandidate>;
  confirmCandidate(candidate: unknown, name: string, targetSessionId?: string): Promise<AutomationDefinition>;
  updateDefinition(
    id: string,
    candidate: unknown,
    name: string,
    targetSessionId: string | undefined,
    enabled: boolean,
  ): Promise<AutomationDefinition>;
  setEnabled(id: string, enabled: boolean): Promise<AutomationDefinition>;
  deleteDefinition(id: string): boolean;
  list(): AutomationDefinition[];
  /** 取消并等待本服务当前的手动及自动触发，供宿主停机清理。 */
  cancelPending?(): Promise<void>;
  trigger(id: string, input: {
    trigger: "manual" | "schedule" | "idle";
    /** 仅手动入口可请求一次实际执行的终态。 */
    runOnce?: true;
    sessionId: string;
    taskId?: string;
    routeId: string;
    signal?: AbortSignal;
  }): Promise<DispatchOutcome | void>;
}

function requiredText(raw: unknown, error: string): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error(error);
  return raw.trim();
}

function optionalTargetSessionId(raw: unknown): string {
  if (raw === undefined) return "";
  return requiredText(raw, "automation target session is required");
}

const DEFAULT_TIMEOUT_MS = 60_000;

export function createAutomationService(options: AutomationServiceOptions): AutomationService {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const nextId = options.id ?? (() => `automation_${Date.now().toString(36)}`);
  const running = new Map<string, {
    definition: AutomationDefinition;
    controller: AbortController;
    settled: Promise<void>;
    disabledLoop: boolean;
  }>();

  function sameExecution(a: AutomationDefinition, b: AutomationDefinition): boolean {
    return a.enabled === b.enabled && a.targetSessionId === b.targetSessionId && a.name === b.name
      && isDeepStrictEqual(a.candidate, b.candidate) && isDeepStrictEqual(a.loop, b.loop);
  }

  function save(definition: AutomationDefinition, current?: AutomationDefinition): AutomationDefinition {
    // 调度器以更新时间识别替换。重复启用与原样保存不应重置定时器或中止正在执行的回合。
    if (current && sameExecution(current, definition)) return current;
    const active = running.get(definition.id);
    options.store.save(definition);
    // 持久化成功后才取消旧请求，不能等待它退出，循环任务可能在自己的完成回调中停用。
    if (active && !active.controller.signal.aborted && !sameExecution(active.definition, definition)) {
      active.disabledLoop = !!active.definition.loop && !definition.enabled
        && sameExecution(active.definition, { ...definition, enabled: true });
      active.controller.abort();
    }
    return definition;
  }

  function currentForUpdate(rawId: string, enabled: boolean): AutomationDefinition {
    const id = requiredText(rawId, "automation id is required");
    if (typeof enabled !== "boolean") throw new Error("automation enabled flag is required");
    const current = options.store.list().find((definition) => definition.id === id);
    if (!current) throw new Error("automation not found");
    return current;
  }

  return {
    async generateCandidate(prompt) {
      const normalized = requiredText(prompt, "automation prompt is required");
      const candidateModel = typeof options.candidateModel === "function"
        ? await options.candidateModel()
        : options.candidateModel;
      const result = await options.candidateService.generate({
        model: candidateModel,
        messages: [{ role: "user", parts: [{ type: "text", text: normalized }] }],
      });
      return requireCurrentCandidate(result.candidate);
    },

    async confirmCandidate(rawCandidate, rawName, rawTargetSessionId) {
      const name = requiredText(rawName, "automation name is required");
      const targetSessionId = optionalTargetSessionId(rawTargetSessionId);
      const candidate = requireCurrentCandidate(rawCandidate);
      if (candidate.trigger.kind !== "manual" && !targetSessionId) {
        throw new Error("automation target session is required");
      }
      const timestamp = now();
      const definition: AutomationDefinition = {
        id: nextId(),
        name,
        candidate,
        ...(targetSessionId ? { targetSessionId } : {}),
        enabled: true,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      return save(definition);
    },

    async updateDefinition(rawId, rawCandidate, rawName, rawTargetSessionId, enabled) {
      const current = currentForUpdate(rawId, enabled);
      const name = requiredText(rawName, "automation name is required");
      const targetSessionId = optionalTargetSessionId(rawTargetSessionId);
      const candidate = requireCurrentCandidate(rawCandidate);
      if (candidate.trigger.kind !== "manual" && !targetSessionId) {
        throw new Error("automation target session is required");
      }
      const definition: AutomationDefinition = {
        id: current.id,
        name,
        candidate,
        ...(targetSessionId ? { targetSessionId } : {}),
        ...(current.loop ? { loop: current.loop } : {}),
        enabled,
        createdAt: current.createdAt,
        updatedAt: now(),
      };
      return save(definition, current);
    },

    async setEnabled(rawId, enabled) {
      const current = currentForUpdate(rawId, enabled);
      const candidate = parseStoredCandidate(current.candidate);
      if (!candidate) throw new Error("invalid automation candidate");
      if (enabled && isTimed(candidate)) requiredText(current.targetSessionId, "automation target session is required");
      // 只改开关与更新时间，保留原定义中的扩展字段和旧表达式。
      return save({ ...current, enabled, updatedAt: now() }, current);
    },

    deleteDefinition(rawId) {
      const id = requiredText(rawId, "automation id is required");
      const active = running.get(id);
      const removed = options.store.remove(id);
      if (removed) active?.controller.abort();
      return removed;
    },

    async cancelPending() {
      const pending = [...running.values()];
      for (const request of pending) request.controller.abort();
      await Promise.all(pending.map((request) => request.settled));
    },

    list() {
      return options.store.list().filter((definition) =>
        definition.id.length > 0 && definition.name.trim().length > 0 && parseStoredCandidate(definition.candidate) !== undefined,
      );
    },

    async trigger(rawId, input) {
      const id = requiredText(rawId, "automation id is required");
      const { signal, runOnce } = input;
      if (runOnce !== undefined && (runOnce !== true || input.trigger !== "manual")) {
        throw new Error("invalid automation trigger");
      }
      const cancelled = runOnce ? { status: "cancelled" as const } : undefined;
      if (signal?.aborted) return cancelled;
      if (typeof input.sessionId !== "string" || !input.sessionId.trim()) throw new Error("automation session is required");
      if (input.trigger !== "manual" && input.trigger !== "schedule" && input.trigger !== "idle") {
        throw new Error("invalid automation trigger");
      }
      if (typeof input.routeId !== "string" || !input.routeId.trim()) throw new Error("automation route is required");
      const definition = options.store.list().find((item) => item.id === id);
      if (!definition) throw new Error("automation not found");
      const candidate = parseStoredCandidate(definition.candidate);
      if (!candidate) throw new Error("invalid automation candidate");
      if (!definition.enabled) throw new Error("automation is disabled");
      if (input.trigger !== "manual" && !isTimed(candidate)) throw new Error("invalid automation trigger");
      // 只有未保存目标的手动触发允许临时选择会话。损坏的已存目标不能降级成未绑定。
      const target = definition.targetSessionId;
      if (target !== undefined || input.trigger !== "manual") {
        if (requiredText(target, "automation target session is required") !== target || target !== input.sessionId) {
          throw new Error("automation target session mismatch");
        }
      }
      if (running.has(id)) throw new Error("automation already running");
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(abort, timeoutMs);
      let finish!: () => void;
      const settled = new Promise<void>((resolve) => { finish = resolve; });
      const active = { definition, controller, settled, disabledLoop: false };
      running.set(id, active);
      try {
        if (signal?.aborted) return cancelled;
        const outcome = await options.dispatch.dispatch({
          automationId: definition.id,
          candidate,
          trigger: input.trigger,
          ...(runOnce ? { runOnce } : {}),
          sessionId: input.sessionId,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          routeId: input.routeId,
          signal: controller.signal,
          timeoutMs,
        });
        if (!runOnce) return outcome;
        // 循环运行可在确认完成后自行停用。仅有产出或空返回值均不能证明回合成功。
        const completedLoop = active.disabledLoop && outcome?.status === "completed" && !signal?.aborted;
        if (controller.signal.aborted && !completedLoop) return cancelled;
        const status = outcome?.status === "completed" || outcome?.status === "cancelled" ? outcome.status : "failed";
        return { status, ...(typeof outcome?.productive === "boolean" ? { productive: outcome.productive } : {}) };
      } catch (error) {
        if (!runOnce) throw error;
        return controller.signal.aborted ? cancelled : { status: "failed" };
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (!controller.signal.aborted) controller.abort();
        running.delete(id);
        finish();
      }
    },
  };
}
