import type { AutomationDefinition, AutomationLoopPayload, DispatchOutcome } from "./types";
import { isTimed, parseStoredCandidate, type TimedAutomationCandidate } from "./candidate";
import { sameExecution } from "./definition";
import { assertAutomationProgress, automationLimitReached } from "./progress";

export interface AutomaticAutomationTriggerInput {
  trigger: "schedule" | "idle";
  expectedUpdatedAt?: number;
  sessionId: string;
  routeId: string;
  signal: AbortSignal;
}

export interface AutomationDispatcherOptions {
  list(): readonly AutomationDefinition[];
  trigger(id: string, input: AutomaticAutomationTriggerInput): Promise<DispatchOutcome | void>;
  isIdle(minimumIdleMs: number): boolean;
  setTimer?(callback: () => void, delayMs: number): unknown;
  clearTimer?(timer: unknown): void;
  onActivity?(listener: () => void): () => void;
  log?(message: string, data: { id: string; trigger: "schedule" | "idle"; error: "dispatch rejected" }): void;
}

export interface AutomationDispatcher {
  start(): void;
  sync(definitions: readonly AutomationDefinition[]): void;
  remove(id: string): void;
  dispose(): Promise<void>;
}

type AutomaticDefinition = AutomationDefinition & {
  targetSessionId: string;
  candidate: TimedAutomationCandidate;
};

interface ActiveDispatch {
  definition: AutomaticDefinition;
  controller: AbortController;
  settled: Promise<void>;
}

interface Registration {
  definition: AutomaticDefinition;
  fingerprint: string;
  timer?: unknown;
  /** Dynamic pacing state; unset until the first outcome adjusts the interval. */
  intervalMs?: number;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// 单次等待超过有符号 32 位上限会被运行时改成 1 毫秒。
const MAX_TIMER_MS = 2 ** 31 - 1;
const DEFAULT_MIN_LOOP_INTERVAL_MS = 60_000;
const DEFAULT_MAX_LOOP_INTERVAL_MS = 1_800_000;
const PRODUCTIVE_INTERVAL_FACTOR = 0.8;
const UNPRODUCTIVE_INTERVAL_FACTOR = 1.5;

function validLoopPayload(loop: unknown): loop is AutomationLoopPayload {
  if (!loop || typeof loop !== "object") return false;
  const loopFile = (loop as { loopFile?: unknown }).loopFile;
  return typeof loopFile === "string" && loopFile.trim().length > 0;
}

/** Normalized pacing window for loop definitions that opt into dynamic pacing. */
function loopPacing(definition: AutomationDefinition): { minMs: number; maxMs: number } | undefined {
  if (!validLoopPayload(definition.loop)) return undefined;
  const pacing = definition.loop.pacing;
  if (!pacing || typeof pacing !== "object") return undefined;
  const rawMin = (pacing as { minMs?: unknown }).minMs;
  const rawMax = (pacing as { maxMs?: unknown }).maxMs;
  const minMs = isPositiveInteger(rawMin) ? rawMin : DEFAULT_MIN_LOOP_INTERVAL_MS;
  const maxMs = isPositiveInteger(rawMax) ? rawMax : DEFAULT_MAX_LOOP_INTERVAL_MS;
  return minMs <= maxMs ? { minMs, maxMs } : { minMs: maxMs, maxMs: minMs };
}

function configuredIntervalMs(definition: AutomaticDefinition): number {
  const trigger = definition.candidate.trigger;
  return trigger.kind === "schedule" ? trigger.everyMs : trigger.idleForMs;
}

function automaticDefinition(definition: AutomationDefinition): AutomaticDefinition | undefined {
  if (definition.enabled !== true || typeof definition.targetSessionId !== "string" || !definition.targetSessionId.trim()) return undefined;
  try { assertAutomationProgress(definition); } catch { return undefined; }
  const candidate = parseStoredCandidate(definition.candidate);
  if (!candidate || !isTimed(candidate)) return undefined;
  return { ...definition, candidate, targetSessionId: definition.targetSessionId };
}

function loopFingerprintPart(definition: AutomationDefinition): string {
  if (!validLoopPayload(definition.loop)) return "";
  const loopFile = definition.loop.loopFile.trim();
  const pacing = loopPacing(definition);
  return pacing ? `:loop:${loopFile}:${pacing.minMs}:${pacing.maxMs}` : `:loop:${loopFile}`;
}

function fingerprint(definition: AutomaticDefinition): string {
  const trigger = definition.candidate.trigger;
  const base = trigger.kind === "schedule"
    ? `${definition.updatedAt}:schedule:${definition.targetSessionId}:${trigger.everyMs}`
    : `${definition.updatedAt}:idle:${definition.targetSessionId}:${trigger.idleForMs}`;
  return base + loopFingerprintPart(definition);
}

export function createAutomationDispatcher(options: AutomationDispatcherOptions): AutomationDispatcher {
  const setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));
  const registrations = new Map<string, Registration>();
  const active = new Map<string, ActiveDispatch>();
  let disposed = false;
  let unsubscribeActivity: (() => void) | undefined;

  const clearRegistrationTimer = (registration: Registration): void => {
    if (registration.timer !== undefined) {
      clearTimer(registration.timer);
      registration.timer = undefined;
    }
  };

  function reconcile(id: string, replacement?: AutomaticDefinition) {
    const registration = registrations.get(id);
    const inFlight = active.get(id);
    // 次数用完只撤计时器，最后一次仍有独立的信号与停机清理。
    if (inFlight && (!replacement || !sameExecution(inFlight.definition, replacement))) {
      inFlight.controller.abort();
    }
    if (!replacement || automationLimitReached(replacement)) {
      if (registration) clearRegistrationTimer(registration);
      registrations.delete(id);
      return;
    }
    const key = fingerprint(replacement);
    if (registration?.fingerprint === key) {
      registration.definition = replacement;
      return;
    }
    if (registration) clearRegistrationTimer(registration);
    const next: Registration = { definition: replacement, fingerprint: key };
    registrations.set(id, next);
    schedule(next);
  }

  function currentRegistration(registration: Registration) {
    // 仅使用 sync 注入清单的旧调用方没有可重读的来源。
    if (!unsubscribeActivity) return true;
    const { id } = registration.definition;
    try {
      const entry = options.list().find((item) => item.id === id);
      reconcile(id, entry && automaticDefinition(entry));
    } catch {
      // 读失败时不按旧额度派发，下个周期重查。
      schedule(registration);
      return false;
    }
    return registrations.get(id) === registration;
  }

  const schedule = (registration: Registration, remainingMs?: number): void => {
    if (disposed || active.has(registration.definition.id)) return;
    clearRegistrationTimer(registration);
    const trigger = registration.definition.candidate.trigger;
    const delayMs = remainingMs ?? registration.intervalMs ?? configuredIntervalMs(registration.definition);
    const chunk = Math.min(delayMs, MAX_TIMER_MS);
    const timer = setTimer(() => {
      if (disposed || registration.timer !== timer || registrations.get(registration.definition.id) !== registration) return;
      registration.timer = undefined;
      if (!currentRegistration(registration)) return;
      if (delayMs > chunk) {
        schedule(registration, delayMs - chunk);
        return;
      }
      if (trigger.kind === "idle" && !options.isIdle(trigger.idleForMs)) {
        schedule(registration);
        return;
      }
      void dispatch(registration);
    }, chunk);
    registration.timer = timer;
  };

  /** Adjusts the dynamic pacing interval from one dispatch outcome; no-op without loop pacing. */
  const applyPacing = (registration: Registration, outcome: DispatchOutcome | void): void => {
    const pacing = loopPacing(registration.definition);
    if (!pacing || !outcome) return;
    const currentMs = registration.intervalMs ?? configuredIntervalMs(registration.definition);
    const scaled = outcome.productive !== false
      ? currentMs * PRODUCTIVE_INTERVAL_FACTOR
      : currentMs * UNPRODUCTIVE_INTERVAL_FACTOR;
    registration.intervalMs = Math.round(Math.min(Math.max(scaled, pacing.minMs), pacing.maxMs));
  };

  const dispatch = async (registration: Registration): Promise<void> => {
    const { definition } = registration;
    if (disposed || registrations.get(definition.id) !== registration || active.has(definition.id)) return;
    const trigger = definition.candidate.trigger.kind;
    const controller = new AbortController();
    let resolveSettled: (() => void) | undefined;
    const activeDispatch: ActiveDispatch = {
      definition,
      controller,
      settled: new Promise<void>((resolve) => { resolveSettled = resolve; }),
    };
    active.set(definition.id, activeDispatch);
    let outcome: DispatchOutcome | void = undefined;
    try {
      outcome = await options.trigger(definition.id, {
        trigger,
        expectedUpdatedAt: definition.updatedAt,
        sessionId: definition.targetSessionId,
        routeId: definition.target?.routeId ?? "main",
        signal: controller.signal,
      });
    } catch {
      options.log?.("automation dispatch failed", { id: definition.id, trigger, error: "dispatch rejected" });
      // A rejected dispatch is an unproductive turn: reuse the backoff path so loop pacing widens instead of stalling.
      outcome = { productive: false };
    } finally {
      if (!controller.signal.aborted) controller.abort();
      if (active.get(definition.id) === activeDispatch) active.delete(definition.id);
      resolveSettled?.();
      const current = registrations.get(definition.id);
      if (!disposed && current && currentRegistration(current)) {
        // Only the dispatch's own registration may consume its outcome; a rebuilt one restarts from the configured interval.
        if (current === registration) applyPacing(current, outcome);
        schedule(current);
      }
    }
  };

  return {
    start(): void {
      if (disposed || unsubscribeActivity) return;
      const definitions = options.list();
      unsubscribeActivity = options.onActivity?.(() => {
        for (const registration of registrations.values()) {
          if (registration.definition.candidate.trigger.kind === "idle") schedule(registration);
        }
      }) ?? (() => undefined);
      this.sync(definitions);
    },

    sync(definitions): void {
      if (disposed) return;
      const next = new Map<string, AutomaticDefinition>();
      for (const definition of definitions) {
        const automatic = automaticDefinition(definition);
        if (automatic) next.set(automatic.id, automatic);
      }
      for (const id of new Set([...registrations.keys(), ...active.keys(), ...next.keys()])) {
        reconcile(id, next.get(id));
      }
    },

    remove: (id) => reconcile(id),

    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      unsubscribeActivity?.();
      unsubscribeActivity = undefined;
      for (const registration of registrations.values()) clearRegistrationTimer(registration);
      registrations.clear();
      const activeDispatches = [...active.values()];
      for (const activeDispatch of activeDispatches) activeDispatch.controller.abort();
      await Promise.all(activeDispatches.map((activeDispatch) => activeDispatch.settled));
      active.clear();
    },
  };
}
