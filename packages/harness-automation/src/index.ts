import { randomUUID } from "node:crypto";
import { candidateForSave, isTimed, parseStoredCandidate, requireCurrentCandidate } from "./candidate";
import { definitionFor, requiredText, resolveTarget, sameExecution } from "./definition";
import { assertAutomationProgress, timestamp } from "./progress";
import { reserveRun } from "./runs";
import type { AutomationDefinition, AutomationSaveOptions, AutomationService, AutomationServiceOptions, DispatchOutcome } from "./types";

export type * from "./types";
export { assertAutomationProgress, automationLimitReached } from "./progress";
export { parseStoredCandidate, type StoredAutomationCandidate } from "./candidate";
export { createAutomationDispatcher } from "./dispatcher";
export type {
  AutomationDispatcher,
  AutomationDispatcherOptions,
  AutomaticAutomationTriggerInput,
} from "./dispatcher";
export type { AutomationCandidate } from "@innocenceharness/harness-ai-runtime";

const DEFAULT_TIMEOUT_MS = 60_000;

export function createAutomationService(options: AutomationServiceOptions): AutomationService {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const nextId = options.id ?? (() => `automation_${randomUUID()}`);
  const running = new Map<string, {
    definition: AutomationDefinition;
    controller: AbortController;
    settled: Promise<void>;
    disabledLoop: boolean;
  }>();

  function save(definition: AutomationDefinition, current?: AutomationDefinition): AutomationDefinition {
    assertAutomationProgress(definition);
    const active = running.get(definition.id);
    if (current) {
      const unchanged = sameExecution(current, definition) && current.maxRuns === definition.maxRuns &&
        !!current.independent === !!definition.independent;
      if (unchanged && (current.target || !definition.target)) return current;
      // 首次补齐旧目标证据不属于用户改写，也不重置现有计时器。
      if (!unchanged) definition.updatedAt = timestamp(now, current.updatedAt + 1);
    } else if (active || options.store.list().some((item) => item.id === definition.id)) {
      throw new Error("duplicate automation id");
    }
    options.store.save(definition);
    // 持久化成功后才取消旧请求，不能等待它退出，循环任务可能在自己的完成回调中停用。
    const obsolete = active && active.definition.updatedAt !== definition.updatedAt &&
      definition.history?.at(-1)?.status === "reserved";
    if (active && !active.controller.signal.aborted && (obsolete || !sameExecution(active.definition, definition))) {
      active.disabledLoop = !!active.definition.loop && !definition.enabled
        && sameExecution(active.definition, { ...definition, enabled: true });
      active.controller.abort();
    }
    return definition;
  }

  function edit(
    rawCandidate: unknown, rawName: string, rawSession: string | undefined, enabled: boolean,
    controls: AutomationSaveOptions, current?: AutomationDefinition,
  ) {
    if (!controls || typeof controls !== "object" || Array.isArray(controls) ||
        (!current && controls.expectedUpdatedAt !== undefined)) throw new Error("invalid automation options");
    if (typeof enabled !== "boolean") throw new Error("automation enabled flag is required");
    const name = requiredText(rawName, "automation name is required");
    const sessionId = rawSession === undefined ? "" : requiredText(rawSession, "automation target session is required");
    const candidate = candidateForSave(rawCandidate, current?.candidate, !!options.resolveTarget);
    if (isTimed(candidate) && !sessionId) throw new Error("automation target session is required");
    const createdAt = current?.createdAt ?? timestamp(now);
    const definition: AutomationDefinition = {
      ...current, id: current?.id ?? requiredText(nextId(), "automation id is required"),
      name, candidate, enabled, createdAt, updatedAt: current?.updatedAt ?? createdAt,
    };
    if (sessionId !== current?.targetSessionId) {
      delete definition.targetSessionId;
      delete definition.target;
      delete definition.independent;
    }
    if (sessionId) {
      definition.targetSessionId = sessionId;
      if (options.resolveTarget) definition.target = resolveTarget(options, sessionId, definition.target);
    }
    if (controls.independent !== undefined) definition.independent = controls.independent;
    if (controls.maxRuns === null) delete definition.maxRuns;
    else if (controls.maxRuns !== undefined) definition.maxRuns = controls.maxRuns;
    return save(definition, current);
  }

  return {
    async generateCandidate(prompt, signal) {
      signal?.throwIfAborted();
      const normalized = requiredText(prompt, "automation prompt is required");
      const candidateModel = typeof options.candidateModel === "function"
        ? await options.candidateModel()
        : options.candidateModel;
      signal?.throwIfAborted();
      const result = await options.candidateService.generate({
        ...(signal && { signal }),
        model: candidateModel,
        messages: [{ role: "user", parts: [{ type: "text", text: normalized }] }],
      });
      signal?.throwIfAborted();
      return requireCurrentCandidate(result.candidate);
    },

    async confirmCandidate(rawCandidate, rawName, rawTargetSessionId, controls = {}) {
      const enabled = controls?.enabled === undefined ? true : controls.enabled;
      return edit(rawCandidate, rawName, rawTargetSessionId, enabled, controls);
    },

    async updateDefinition(rawId, rawCandidate, rawName, rawTargetSessionId, enabled, controls = {}) {
      const id = requiredText(rawId, "automation id is required");
      const current = definitionFor(options, id, controls?.expectedUpdatedAt);
      return edit(rawCandidate, rawName, rawTargetSessionId, enabled, controls, current);
    },

    async setEnabled(rawId, enabled, expectedUpdatedAt) {
      const id = requiredText(rawId, "automation id is required");
      if (typeof enabled !== "boolean") throw new Error("automation enabled flag is required");
      const current = definitionFor(options, id, expectedUpdatedAt);
      const candidate = parseStoredCandidate(current.candidate);
      if (!candidate) throw new Error("invalid automation candidate");
      if (enabled && isTimed(candidate)) requiredText(current.targetSessionId, "automation target session is required");
      const definition = { ...current, enabled };
      if (enabled && options.resolveTarget && current.targetSessionId !== undefined) {
        definition.target = resolveTarget(options, current.targetSessionId, current.target);
      }
      return save(definition, current);
    },

    deleteDefinition(rawId, expectedUpdatedAt) {
      const id = requiredText(rawId, "automation id is required");
      if (expectedUpdatedAt !== undefined) definitionFor(options, id, expectedUpdatedAt);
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
      const definition = definitionFor(options, id, input.expectedUpdatedAt);
      if (!options.resolveTarget && (definition.target || definition.independent || definition.maxRuns !== undefined ||
          definition.history !== undefined || definition.runCount !== undefined)) throw new Error("automation target required");
      const candidate = parseStoredCandidate(definition.candidate);
      if (!candidate) throw new Error("invalid automation candidate");
      if (definition.enabled !== true) throw new Error("automation is disabled");
      if (input.trigger !== "manual" &&
          (!isTimed(candidate) || (options.resolveTarget && candidate.trigger.kind !== input.trigger))) {
        throw new Error("invalid automation trigger");
      }
      // 只有未保存目标的手动触发允许临时选择会话。损坏的已存目标不能降级成未绑定。
      const target = definition.targetSessionId;
      if (target !== undefined || input.trigger !== "manual" || (options.resolveTarget && isTimed(candidate))) {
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
        const reserved = options.resolveTarget
          ? reserveRun(options, definition, input.sessionId, input.trigger, controller.signal) : undefined;
        if (options.resolveTarget && !reserved) return cancelled;
        const { execution } = reserved ?? {};
        const taskId = execution ? execution.target.taskId : input.taskId;
        let outcome: DispatchOutcome | void = undefined;
        try {
          outcome = controller.signal.aborted ? cancelled : await options.dispatch.dispatch({
            automationId: definition.id,
            candidate,
            trigger: input.trigger,
            ...(runOnce ? { runOnce } : {}),
            ...(execution ? { execution } : {}),
            sessionId: input.sessionId,
            ...(taskId ? { taskId } : {}),
            routeId: execution?.target.routeId ?? input.routeId,
            signal: controller.signal,
            timeoutMs,
          });
        } catch (error) {
          if (!reserved) {
            if (!runOnce) throw error;
            return controller.signal.aborted ? cancelled : { status: "failed" };
          }
        }
        const completedLoop = active.disabledLoop && outcome?.status === "completed" &&
          (input.trigger !== "manual" || !signal?.aborted);
        if (reserved) return reserved.finish(outcome, controller.signal.aborted && !completedLoop);
        if (!runOnce) return outcome;
        // 循环运行可在确认完成后自行停用。仅有产出或空返回值均不能证明回合成功。
        if (controller.signal.aborted && !completedLoop) return cancelled;
        const status = outcome?.status === "completed" || outcome?.status === "cancelled" ? outcome.status : "failed";
        return { status, ...(typeof outcome?.productive === "boolean" ? { productive: outcome.productive } : {}) };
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
