import { isDeepStrictEqual } from "node:util";
import {
  parseStoredCandidate, type AutomationDefinition, type AutomationRun, type AutomationService,
} from "@innocenceharness/harness-automation";
import type {
  AutomationDefinition as View, AutomationRunLocation, AutomationRunView,
} from "../shared/automationIpc";
import type { TurnReviewQuery } from "../shared/turnReviewIpc";
import type { AutomationTargets } from "./automationTargets";
import { requireSessionHistory } from "./sessions";
import { sessionTurnId } from "./sessionTurnIdentity";

interface Ports {
  service(): Pick<AutomationService, "list">;
  targets: Pick<AutomationTargets, "matches" | "resolve">;
  review(query: TurnReviewQuery): Promise<AutomationReviewSummary | undefined>;
}

export interface AutomationReviewSummary { fileCount: number; partial: boolean }

function projectRun(run: AutomationRun): AutomationRunView {
  const { id, target, trigger, status, reservedAt, startedAt, endedAt } = run;
  return {
    id, sessionId: target.sessionId, trigger, status, reservedAt,
    ...(startedAt === undefined ? {} : { startedAt }), ...(endedAt === undefined ? {} : { endedAt }),
  };
}

export function automationView(definition: AutomationDefinition, targets: Ports["targets"]): View {
  const { id, name, targetSessionId, target, enabled, createdAt, updatedAt, independent, maxRuns, runCount, loop } = definition;
  const candidate = parseStoredCandidate(definition.candidate);
  if (!candidate) throw new Error("Invalid automation");
  const latest = definition.history?.at(-1);
  let missing = false;
  if (targetSessionId) {
    try { missing = target ? !targets.matches(target) : !targets.resolve(targetSessionId); }
    catch { missing = true; }
  }
  return {
    id, name, candidate, enabled, createdAt, updatedAt,
    ...(targetSessionId && { targetSessionId }), ...(independent && { independent }),
    ...(maxRuns === undefined ? {} : { maxRuns }), ...(runCount === undefined ? {} : { runCount }),
    ...(latest && { latestRun: projectRun(latest) }), ...(missing && { targetUnavailable: true }),
    ...(loop && { loop: {
      loopFile: loop.loopFile,
      ...(loop.pacing && { pacing: { minMs: loop.pacing.minMs, maxMs: loop.pacing.maxMs } }),
    } }),
  };
}

/** 历史定位始终使用运行当时的目标和轮次。改绑后的项目和工作区总览不能替代原产物。 */
export function createAutomationResults(ports: Ports) {
  const records = (id: string) => ports.service().list().find((item) => item.id === id)?.history ?? [];
  const history = (id: string) => records(id).map(projectRun).reverse();
  async function locate(id: string, runId: string): Promise<AutomationRunLocation> {
    const lookup = () => records(id).find((row) => row.id === runId);
    const run = lookup();
    if (!run) return { kind: "unavailable", reason: "missing" };
    if (run.status === "reserved" || run.status === "running") return { kind: "unavailable", reason: "active" };
    if (run.startedAt === undefined) return { kind: "unavailable", reason: "notStarted" };
    const { target } = run;
    const { sessionId, taskId, routeId } = target;
    if (!ports.targets.matches(target)) return { kind: "unavailable", reason: "target" };
    if (taskId) return { kind: "task", sessionId, taskId, routeId };
    const current = () => requireSessionHistory(sessionId).messages.filter((message) =>
      message.role === "assistant" && sessionTurnId(message) === runId);
    const messages = current();
    const original = messages[0];
    if (messages.length !== 1 || !original || original.streaming) return { kind: "unavailable", reason: "unverified" };
    const messageId = original.id;
    const view = await ports.review({ sessionId, messageId }).catch(() => undefined);
    if (!ports.targets.matches(target) || !isDeepStrictEqual(run, lookup())) return { kind: "unavailable", reason: "target" };
    const fresh = current();
    if (fresh.length !== 1 || fresh[0] !== original || fresh[0].id !== messageId) {
      return { kind: "unavailable", reason: "unverified" };
    }
    const turn = requireSessionHistory(sessionId).messages.filter((item) =>
      item.role === "assistant" && !item.streaming && item.id).indexOf(original) + 1;
    if (!turn) return { kind: "unavailable", reason: "unverified" };
    const fileCount = view?.fileCount ?? 0;
    const partial = !view || view.partial;
    const changes = fileCount ? "files" : partial ? "unverified" : "empty";
    return { kind: "turn", sessionId, messageId, turn, fileCount, partial, changes };
  }
  return { history, locate };
}
