import { AsyncLocalStorage } from "node:async_hooks";
import {
  BudgetError, createBudgetService, type BudgetPrice, type BudgetScope, type BudgetService,
  type BudgetStorage, type BudgetView, type ModelCallGate, type ModelCallReceipt,
} from "@innocenceharness/harness-budget";
import { resolveActive, type HarnessSettings, type RuntimeSendRequest } from "@innocenceharness/harness-electron";
import type { BudgetAutomationCheck, BudgetChange, BudgetFailure, BudgetResult, BudgetTarget, BudgetUpdateRequest } from "../shared/budgetIpc";

interface BudgetPorts {
  storage(): BudgetStorage;
  sessionCreatedAt(id: string): number | undefined;
  automationCreatedAt(id: string): number | undefined;
  matchesAutomation?(check: BudgetAutomationCheck, target: BudgetTarget): boolean;
  settings(): HarnessSettings;
  closing(): boolean;
  changed(event: BudgetChange): void;
}

type Source = "manual" | "teammate" | "background" | { automationId: string };
const background: BudgetScope = { kind: "background", id: "all", createdAt: 0 };
const targetOf = (scope: BudgetScope): BudgetTarget => scope.kind === "background" ? { kind: scope.kind }
  : { kind: scope.kind, id: scope.id };
const failure = (error: unknown): BudgetFailure => error instanceof BudgetError ? error.reason : "storage";

function blockedSource(scopes: BudgetScope[], started: boolean): BudgetChange["source"] {
  const sessionId = scopes.find(scope => scope.kind === "session")?.id;
  const owner = scopes.find(scope => scope.kind !== "session");
  if (!sessionId || !owner) return;
  if (owner.kind === "background") return { kind: "background", sessionId };
  return { kind: "automation", id: owner.id, sessionId, started };
}

function priceOf(settings: HarnessSettings): BudgetPrice {
  const { activeProfileId: providerId, activeModel: modelId } = settings;
  const profiles = settings.profiles.filter((profile) => profile.id === providerId);
  const models = profiles.length === 1 ? profiles[0]!.models.filter((model) => model.id === modelId) : [];
  const entry = models.length === 1 ? models[0] : undefined;
  return {
    providerId, modelId,
    ...(entry?.priceInput !== undefined && { priceInput: entry.priceInput }),
    ...(entry?.priceCachedInput !== undefined && { priceCachedInput: entry.priceCachedInput }),
    ...(entry?.priceOutput !== undefined && { priceOutput: entry.priceOutput }),
  };
}

function summary(view: BudgetView): BudgetResult {
  const { scope, ...publicFields } = view;
  return { ok: true, budget: { ...publicFields, target: targetOf(scope) } };
}

/** 应用根只在首次使用时读取。宿主捕获运行归属，传给模型层的端口不携带配置或路径。 */
export function createBudgetHost(ports: BudgetPorts) {
  const context = new AsyncLocalStorage<BudgetScope[]>();
  const reported = new Map<string, string>();
  let service: BudgetService | undefined;
  let storage: BudgetStorage | undefined;
  let moving = false;
  let closed = false;
  const available = () => !closed && !moving && !ports.closing();

  function notify(event: BudgetChange) {
    try { ports.changed(event); } catch { /* 窗口状态不能影响请求记账。 */ }
  }

  function current(): BudgetService {
    if (!available()) throw new BudgetError("disabled");
    if (!service) {
      const next = createBudgetService({
        storage: storage ??= ports.storage(),
        changed(scope, event) {
          const target = targetOf(scope);
          reported.delete(JSON.stringify(target));
          notify({ target, event });
        },
      });
      next.recover();
      service = next;
    }
    return service;
  }

  function scopeFor(target: BudgetTarget): BudgetScope | undefined {
    if (!target || typeof target !== "object" || Array.isArray(target)) return;
    if (target.kind === "background") return Object.keys(target).length === 1 ? background : undefined;
    if ((target.kind !== "session" && target.kind !== "automation") || Object.keys(target).length !== 2 ||
        typeof target.id !== "string" || !target.id || target.id !== target.id.trim()) return;
    const createdAt = target.kind === "session" ? ports.sessionCreatedAt(target.id) : ports.automationCreatedAt(target.id);
    if (createdAt === undefined) return;
    return { kind: target.kind, id: target.id, createdAt };
  }

  function sessionScope(id: string) {
    const scope = scopeFor({ kind: "session", id });
    if (!scope) throw new BudgetError("invalid");
    return scope;
  }

  function blocked(scopes: BudgetScope[], price: BudgetPrice, error: unknown, stage: "request" | "trial" | "wake" = "request") {
    const original = failure(error);
    const source = blockedSource(scopes, stage === "request");
    for (const scope of scopes) {
      let reason = original;
      if (service && reason !== "storage" && reason !== "disabled") {
        try { service.check([scope], price); continue; }
        catch (cause) { reason = failure(cause); }
      }
      const target = targetOf(scope);
      const key = JSON.stringify(target);
      // 周期性预检不要反复打扰；另一笔后台作业、临时目标或实际调用各自反馈。
      const notice = JSON.stringify([reason, source, scope.createdAt]);
      if (stage === "wake" && reported.get(key) === notice) continue;
      if (reported.size >= 256) reported.clear();
      reported.set(key, notice);
      notify({ target, event: "blocked", reason, ...(source && { source }) });
    }
  }

  function check(scopes: BudgetScope[], trial: boolean) {
    const settings = ports.settings();
    if (resolveActive(settings).kind === "mock") return;
    const price = priceOf(settings);
    try { current().check(scopes, price); }
    catch (error) { blocked(scopes, price, error, trial ? "trial" : "wake"); throw new BudgetError("disabled"); }
  }

  /** 队列中的请求保存自己的范围，模型下一步使用当时已提交的单价。 */
  function bind(request: RuntimeSendRequest, source: Source = "manual"): RuntimeSendRequest {
    let session: BudgetScope;
    try { session = sessionScope(request.sessionId); }
    catch {
      // 普通与后台发送可能已经放置时间线占位。由运行时走正常出错收尾，不能在提交端留下悬挂的请求。
      return {
        ...request, interactionMode: "queue",
        beforePrompt() { throw new Error("Session identity unavailable"); },
      };
    }
    const scopes = [session];
    if (source === "background") scopes.push(background);
    if (typeof source === "object") {
      const scope = scopeFor({ kind: "automation", id: source.automationId });
      if (!scope) throw new BudgetError("invalid");
      scopes.push(scope);
    }
    if (source === "teammate") {
      const parent = context.getStore();
      if (!parent?.some((item) => item.kind === "session" && item.id === session.id && item.createdAt === session.createdAt)) {
        throw new BudgetError("invalid");
      }
      scopes.push(...parent.filter((item) => item.kind !== "session"));
    }
    return { ...request, runInScope: (run) => context.run(scopes, run) };
  }

  function gate(settings: HarnessSettings): ModelCallGate {
    const scopes = context.getStore();
    const price = priceOf(settings);
    return {
      async begin(signal) {
        signal?.throwIfAborted();
        if (!scopes?.length) throw new BudgetError("invalid");
        try {
          const receipt = await current().gate(scopes, price).begin(signal);
          // 排队期间可能已经进入关机或迁移。此时模型尚未调用，撤销这笔预留。
          if (!available() || signal?.aborted) {
            await receipt?.cancel();
            throw new BudgetError("disabled");
          }
          for (const scope of scopes) reported.delete(JSON.stringify(targetOf(scope)));
          if (!receipt) return;
          const settle = async (work: () => Promise<void>) => {
            try { await work(); }
            catch {
              const issue = new BudgetError("storage");
              blocked(scopes, price, issue);
              throw issue;
            }
          };
          return {
            finish: (usage) => settle(() => receipt.finish(usage)),
            cancel: () => settle(() => receipt.cancel()),
          } satisfies ModelCallReceipt;
        } catch (error) {
          signal?.throwIfAborted();
          blocked(scopes, price, error);
          throw new BudgetError(failure(error) === "storage" ? "storage" : "disabled");
        }
      },
    };
  }

  function canTransfer() {
    try { return !service?.busy() && !storage?.read().pending.length; }
    catch { return false; }
  }

  return {
    bind, gate, available,
    canTransfer,
    checkRun(id: string, createdAt: number, sessionId: string, trigger?: "manual" | "schedule" | "idle") {
      check([sessionScope(sessionId), { kind: "automation", id, createdAt }], trigger === "manual");
    },
    get(target: BudgetTarget): BudgetResult {
      try {
        const scope = scopeFor(target);
        return scope ? summary(current().view(scope)) : { ok: false, reason: "missing" };
      } catch (error) { return { ok: false, reason: failure(error) }; }
    },
    update(request: BudgetUpdateRequest): BudgetResult {
      try {
        if (!request || typeof request !== "object" || Array.isArray(request) ||
            Object.keys(request).some((key) => !["target", "expectedRevision", "policy", "action", "expectedAutomation"].includes(key))) {
          return { ok: false, reason: "invalid" };
        }
        const { target, expectedAutomation, ...input } = request;
        if (expectedAutomation !== undefined && !ports.matchesAutomation?.(expectedAutomation, target))
          return { ok: false, reason: "association" };
        const scope = scopeFor(target);
        return scope ? summary(current().update(scope, input)) : { ok: false, reason: "missing" };
      } catch (error) { return { ok: false, reason: failure(error) }; }
    },
    busy: () => moving || !!service?.busy(),
    async migrate(action: () => Promise<{ ok: boolean; error?: string }>) {
      if (!available() || !canTransfer()) return { ok: false, error: "Budget is busy" };
      moving = true;
      let committed = false;
      try {
        const result = await action();
        committed = result.ok;
        return result;
      } finally { moving = committed; }
    },
    async dispose() {
      closed = true;
      try { await service?.dispose(); }
      finally { context.disable(); }
    },
  };
}

export type BudgetHost = ReturnType<typeof createBudgetHost>;
