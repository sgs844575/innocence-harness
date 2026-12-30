import path from "node:path";
import { createAutomationService, type AutomationCandidate, type AutomationService, type AutomationServiceOptions } from "@innocenceharness/harness-automation";
import { createAutomationCandidateService, createStructuredOutputPort } from "@innocenceharness/harness-ai-runtime";
import type { ProviderModel } from "@innocenceharness/harness-providers";
import type { BudgetAutomationCheck, BudgetTarget } from "../shared/budgetIpc";
import type { AutomationTriggerRequest } from "../shared/automationIpc";
import type { ChatAutomationStartedEvent } from "../shared/ipc";
import type { TurnReviewQuery } from "../shared/turnReviewIpc";
import { appDataRoot } from "./appDataRoot";
import { createAutomationLifecycle, type AutomationLifecycle } from "./automationLifecycle";
import { createAutomationStore } from "./automationStore";
import { createAutomationRuntimeDispatch, type AutomationRuntimePort } from "./automationRuntimeAdapter";
import { createAutomationTargets, rememberLegacyTargets } from "./automationTargets";
import { automationView, createAutomationResults, type AutomationReviewSummary } from "./automationResults";
import { createAutomationManagement } from "./automationManagement";
import { createManualAutomation } from "./manualAutomation";
import { createLazyNotifySink } from "./notifySink";
import type { InputTarget } from "./pendingInputContext";
import * as sessions from "./sessions";

interface Ports {
  runtime: AutomationRuntimePort;
  model(): Promise<ProviderModel>;
  ready(id: string): boolean;
  closing(): boolean;
  resolve(id: string): InputTarget;
  binding(id: string): { taskId: string; routeId: string } | undefined;
  route(taskId: string, routeId: string): { sessionId: string; workspaceRoot: string; taskId: string; routeId: string } | undefined;
  publish(event?: ChatAutomationStartedEvent): void;
  changed(id: string): void;
  checkRun?: AutomationServiceOptions["checkRun"];
  review(query: TurnReviewQuery): Promise<AutomationReviewSummary | undefined>;
  isIdle(ms: number): boolean;
  onActivity(callback: () => void): () => void;
  warn(message: string, details?: unknown): void;
}

/** 统一持有自动执行、人工试运行与历史查询。启动失败可以重读，关闭后不重建。 */
export function createAutomationHost(ports: Ports) {
  let service: AutomationService | undefined;
  let lifecycle: AutomationLifecycle | undefined | null;
  let starting = false;
  const closing = () => lifecycle === null || ports.closing();
  const targets = createAutomationTargets({
    dataRoot: appDataRoot, resolve: ports.resolve,
    ready: (id) => !closing() && control.available() && ports.ready(id),
  });
  const control = createAutomationManagement({
    service: getService, lifecycle: getLifecycle, targets, closing, publish: ports.publish,
    unusedOnDisk(sessionId) {
      const fresh = createAutomationStore(path.join(appDataRoot(), "automations.json"));
      return !fresh.list().some((item) => item.targetSessionId === sessionId ||
        item.history?.some((row) => row.target.sessionId === sessionId));
    },
  });
  const results = createAutomationResults({ service: getService, targets, review: ports.review });
  const manual = createManualAutomation({
    service: getService,
    asShown: targets.asShown,
    session(id) {
      control.requireAvailable();
      if (!ports.ready(id)) throw new Error("Automation target unavailable");
      return sessions.requireSessionHistory(id);
    },
    binding: ports.binding, fallbackRoot: (id) => ports.resolve(id).workspaceRoot, getRoute: ports.route, publish: ports.publish,
  });

  function getService(): AutomationService {
    if (service) return service;
    const file = path.join(appDataRoot(), "automations.json");
    const store = rememberLegacyTargets(createAutomationStore(file, { recoverInterrupted: true }), targets);
    service = createAutomationService({
      store, timeoutMs: 60_000, resolveTarget: targets.resolve, checkRun: ports.checkRun,
      candidateService: createAutomationCandidateService(createStructuredOutputPort()), candidateModel: ports.model,
      changed(id) {
        lifecycle?.sync();
        ports.changed(id);
      },
      dispatch: createAutomationRuntimeDispatch({
        runtime: ports.runtime, prepareManualTurn: manual.prepare, resolveTarget: targets.resolve,
        sessionExists: (id) => !!sessions.getSession(id) && !!sessions.requireSessionHistory(id),
        taskRouteFor: ports.binding,
        notify: createLazyNotifySink(),
        onNotifyError: () => ports.warn("automation notification failed"),
        loop: {
          definitionFor(id) {
            const definition = service?.list().find((item) => item.id === id);
            const loopFile = definition?.loop?.loopFile?.trim();
            return loopFile && definition ? { name: definition.name, loopFile, updatedAt: definition.updatedAt } : undefined;
          },
          async disable(id, expectedUpdatedAt) {
            if (lifecycle && control.available()) await lifecycle.setEnabled(id, false, expectedUpdatedAt);
          },
          onDisableError: () => ports.warn("automation loop disable failed"),
        },
      }),
    });
    return service;
  }

  function getLifecycle(): AutomationLifecycle {
    control.requireAvailable();
    return lifecycle ??= createAutomationLifecycle({
      controlledService: getService(), isIdle: ports.isIdle, onActivity: ports.onActivity, log: ports.warn, changed: ports.changed,
    });
  }

  function start() {
    if (closing()) return;
    starting = true;
    getLifecycle().start();
    starting = false;
  }

  const view = (item: ReturnType<AutomationService["list"]>[number]) => automationView(item, targets);
  return {
    startAutomationLifecycle: start,
    async disposeAutomationLifecycle() {
      starting = false;
      const current = lifecycle;
      lifecycle = null;
      if (current) await current.dispose();
      else await service?.cancelPending?.();
    },
    manual, migrate: control.migrate,
    createdAt: (id: string) => getService().list().find((item) => item.id === id)?.createdAt,
    // 窗口更新通知可能晚于写入请求。紧邻写入同步复核旧窗口关联，以当前定义为准。
    matchesBudget(check: BudgetAutomationCheck, target: BudgetTarget): boolean {
      try {
        if (!check || typeof check.id !== "string" || target.kind === "background") return false;
        const item = getService().list().find(({ id }) => id === check.id);
        if (!item || item.createdAt !== check.createdAt || item.updatedAt !== check.updatedAt ||
            item.targetSessionId !== check.targetSessionId) return false;
        if (target.kind === "automation") return item.id === target.id && check.session === undefined;
        if (!check.session || check.session.id !== target.id ||
            (item.targetSessionId && item.targetSessionId !== target.id)) return false;
        if (item.target && !targets.matches(item.target)) return false;
        return targets.preview(target.id).createdAt === check.session.createdAt;
      } catch { return false; }
    },
    runAutomationOnce: manual.run,
    getAutomationTarget: targets.preview,
    saveAutomation: control.save,
    automationHistory: results.history,
    locateAutomationRun: results.locate,
    async generateAutomationCandidate(prompt: string, signal?: AbortSignal) {
      control.requireAvailable();
      return getService().generateCandidate(prompt, signal);
    },
    listAutomations() {
      if (starting) start();
      return getService().list().map(view);
    },
    async setAutomationEnabled(id: string, enabled: boolean, expectedUpdatedAt?: number, expectedActiveRunId?: string | null) {
      control.checkRunVersion(id, expectedUpdatedAt, expectedActiveRunId);
      if (enabled === true && typeof id === "string") {
        const target = getService().list().find((entry) => entry.id === id.trim())?.targetSessionId;
        if (target && !sessions.getSession(target)) throw new Error("automation session not found");
      }
      return view(await getLifecycle().setEnabled(id, enabled, expectedUpdatedAt));
    },
    deleteAutomation(id: string, expectedUpdatedAt?: number, expectedActiveRunId?: string | null) {
      control.checkRunVersion(id, expectedUpdatedAt, expectedActiveRunId);
      return getLifecycle().delete(id, expectedUpdatedAt);
    },
    async confirmAutomation(candidate: AutomationCandidate, name: string, sessionId?: string) {
      return view(await getLifecycle().confirm(candidate, name, sessionId));
    },
    async updateAutomation(id: string, candidate: AutomationCandidate, name: string, sessionId: string | undefined,
      enabled: boolean, expectedUpdatedAt: number) {
      if (!Number.isSafeInteger(expectedUpdatedAt)) throw new Error("Missing automation version");
      return view(await getLifecycle().update(id, candidate, name, sessionId, enabled, { expectedUpdatedAt }));
    },
    /** 老入口不得冒充调度器、选择任务路由或跳过已保存定义的限制。 */
    async triggerAutomation(input: AutomationTriggerRequest) {
      control.requireAvailable();
      if (input?.trigger !== "manual" || input.routeId !== "main" || input.taskId !== undefined ||
          Object.keys(input).some((key) => !["id", "trigger", "sessionId", "routeId"].includes(key))) {
        throw new Error("Invalid automation trigger");
      }
      const saved = getService().list().find((item) => item.id === input.id);
      if (!saved) throw new Error("Automation not found");
      const result = await manual.run({ id: saved.id, sessionId: input.sessionId, updatedAt: saved.updatedAt, testRun: true });
      if (result.status !== "completed") throw new Error("Automation did not complete");
    },
  };
}
