import { isDeepStrictEqual } from "node:util";
import {
  parseStoredCandidate, type AutomationDefinition, type AutomationService, type StoredAutomationCandidate,
} from "@innocenceharness/harness-automation";
import { activeAutomationRunId, type AutomationSaveRequest, type AutomationSaveResult } from "../shared/automationIpc";
import type { AutomationLifecycle } from "./automationLifecycle";
import { automationView } from "./automationResults";
import type { AutomationTargets } from "./automationTargets";

interface Ports {
  targets: AutomationTargets;
  service(): Pick<AutomationService, "list">;
  lifecycle(): AutomationLifecycle;
  unusedOnDisk(sessionId: string): boolean;
  closing(): boolean;
  publish(): void;
}

const only = (obj: object, keys: string[]) => Object.keys(obj).every((key) => keys.includes(key));
const identifier = (id: unknown): id is string => typeof id === "string" && !!id && id.trim() === id;
const validRun = (value: unknown) => value === null || identifier(value);
const activeRun = (item: AutomationDefinition) => activeAutomationRunId({ latestRun: item.history?.at(-1) });
const failed = (reason: Extract<AutomationSaveResult, { ok: false }>["reason"]): AutomationSaveResult => ({ ok: false, reason });

function validRequest(request: AutomationSaveRequest) {
  if (!request || typeof request !== "object" || Array.isArray(request) ||
      !only(request, ["id", "expectedUpdatedAt", "expectedActiveRunId", "expectedTarget", "target", "name", "maxRuns", "candidate", "enabled"])) return false;
  const { id, expectedUpdatedAt, target, name, maxRuns, enabled } = request;
  if (typeof name !== "string" || !name.trim() || typeof enabled !== "boolean" ||
      (maxRuns !== null && !(Number.isSafeInteger(maxRuns) && maxRuns >= 1 && maxRuns <= 999_999))) return false;
  if (id === undefined ? expectedUpdatedAt !== undefined : !identifier(id) || !Number.isSafeInteger(expectedUpdatedAt)) return false;
  if (request.expectedActiveRunId !== undefined && (!id || !validRun(request.expectedActiveRunId))) return false;
  if (!target || typeof target !== "object" || Array.isArray(target)) return false;
  if (request.expectedTarget !== undefined && (target.kind === "choose" || !target.sessionId)) return false;
  if (target.kind === "choose") return only(target, ["kind"]);
  return only(target, ["kind", "sessionId"]) && (target.kind === "session" ? identifier(target.sessionId) :
    target.kind === "independent" && (target.sessionId === undefined || identifier(target.sessionId)));
}

/** 旧表达式和精确的非整分钟间隔只允许原样保留。所有新时间均按整分钟设置。 */
function candidateOf(request: AutomationSaveRequest, previous?: AutomationDefinition): StoredAutomationCandidate | undefined {
  const candidate = parseStoredCandidate(request.candidate);
  if (!candidate || !isDeepStrictEqual(candidate, request.candidate)) return;
  const { trigger } = candidate;
  if (trigger.kind === "manual") return candidate;
  const ms = "everyMs" in trigger ? trigger.everyMs : "idleForMs" in trigger ? trigger.idleForMs : 0;
  if (request.target.kind === "choose" && ms) return;
  if (previous && isDeepStrictEqual(trigger, parseStoredCandidate(previous.candidate)?.trigger)) return candidate;
  if (ms >= 60_000 && ms <= 43_200 * 60_000 && ms % 60_000 === 0) return candidate;
}

export function createAutomationManagement(ports: Ports) {
  let migrating = false;
  let writes = 0;
  const available = () => !migrating && !ports.closing();
  function requireAvailable() {
    if (!available()) throw new Error("Automation lifecycle disposed");
  }

  // 在同一次主线程处理内核实确认时看到的运行，随后同步交由生命周期保存或删除。
  function checkRunVersion(id: string, version?: number, expected?: string | null) {
    if (expected === undefined) return;
    requireAvailable();
    if (!identifier(id) || !Number.isSafeInteger(version) || !validRun(expected)) {
      throw new Error("Invalid automation confirmation");
    }
    const current = ports.service().list().find((item) => item.id === id);
    if (!current || current.updatedAt !== version || activeRun(current) !== expected) {
      throw new Error("Automation run changed");
    }
  }

  async function save(input: AutomationSaveRequest): Promise<AutomationSaveResult> {
    if (!available()) return failed("unavailable");
    if (!validRequest(input)) return failed("invalid");
    const request = structuredClone(input);
    const { id, name, enabled, expectedUpdatedAt, maxRuns, target } = request;
    writes++;
    let fresh: ReturnType<AutomationTargets["independent"]> | undefined;
    try {
      // 先确认原文档可读，再分配独立目录和会话。
      const definitions = ports.service().list();
      const previous = id ? definitions.find((item) => item.id === id) : undefined;
      if (id && (!previous || previous.updatedAt !== expectedUpdatedAt)) return failed("stale");
      if (previous && request.expectedActiveRunId !== undefined && activeRun(previous) !== request.expectedActiveRunId) {
        return failed("runChanged");
      }
      const candidate = candidateOf(request, previous);
      if (!candidate) return failed("invalid");
      let sessionId = target.kind === "choose" ? undefined : target.sessionId;
      if (target.kind === "independent") {
        if (sessionId !== undefined) {
          if (!previous?.independent || previous.targetSessionId !== sessionId) return failed("target");
        } else {
          fresh = ports.targets.independent(name.trim());
          sessionId = fresh.sessionId;
        }
      }
      if (sessionId) {
        try {
          if (request.expectedTarget !== undefined) {
            if (!ports.targets.asShown(sessionId, request.expectedTarget)) return failed("target");
          } else ports.targets.resolve(sessionId);
          if (previous?.target?.sessionId === sessionId && !ports.targets.matches(previous.target)) return failed("target");
        } catch { return failed("target"); }
      }
      const independent = target.kind === "independent" ||
        (!!previous?.independent && sessionId === previous.targetSessionId);
      const lifecycle = ports.lifecycle();
      const saved = id
        ? await lifecycle.update(id, candidate, name, sessionId, enabled, { maxRuns, expectedUpdatedAt, independent })
        : await lifecycle.confirm(candidate, name, sessionId, { maxRuns, enabled, independent });
      if (fresh) {
        fresh = undefined;
        try { ports.publish(); } catch { /* 新目标已保存，下次加载可重新取得。 */ }
      }
      return { ok: true, definition: automationView(saved, ports.targets) };
    } catch (error) {
      if (error instanceof Error && error.message === "stale automation definition") return failed("stale");
      return failed("storage");
    } finally {
      if (fresh) {
        // 回执丢失时保留已保存的绑定。只能回收确认未发布的空目标。
        try {
          if (ports.unusedOnDisk(fresh.sessionId)) fresh.rollback();
        } catch { /* 不能证明仍未发布，保留供核查。 */ }
      }
      writes--;
    }
  }

  return {
    available, requireAvailable, checkRunVersion, save,
    async migrate(operation: () => Promise<{ ok: boolean; error?: string }>) {
      if (!available() || writes) return { ok: false, error: "Automation is busy" };
      migrating = true;
      let committed = false;
      try {
        const result = await operation();
        committed = result.ok;
        return result;
      } finally {
        migrating = committed;
      }
    },
  };
}
