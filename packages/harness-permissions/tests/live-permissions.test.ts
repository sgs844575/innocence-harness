import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  PermissionEngine, createPermissionsService, resourceGrantKey,
  type AskDecision, type AskResponse, type PermissionAuditEntry, type PermissionClassifier,
  type PermissionPrecheck, type PermissionRequest,
} from "@innocenceharness/harness-permissions";

const request: PermissionRequest = {
  toolName: "Write", args: { path: "draft" },
  resource: { action: "write", kind: "path", scope: "draft" },
  origin: { kind: "main", routeId: "main" },
};
const write = { readOnly: false, sideEffect: "paths" as const };
const changed = {
  decision: "deny", via: "permissionChanged", reasonCode: "permissionChanged", origin: request.origin,
};
const alwaysAllow: PermissionClassifier = { classify: async () => ({ decision: "allow", reason: "Valid scope" }) };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

describe("权限档位与审批生命周期", () => {
  it("退出期间撤销旧引擎的询问，后续配置与迟到答复不能重新授权", async () => {
    const entered = deferred<AbortSignal>();
    const answer = deferred<AskResponse>();
    const engine = new PermissionEngine({
      mode: "ask", liveSettings: true,
      decider: { ask: async (_, signal) => { entered.resolve(signal!); return answer.promise; } },
    });
    const result = engine.resolve(request, write);
    const pending = await entered.promise;
    engine.retire();
    engine.retire();
    expect(pending.aborted).toBe(true);
    expect(engine.getRevision()).toBe(1);
    answer.resolve("allowSession");
    expect(await result).toMatchObject(changed);
    engine.setMode("full");
    expect(await engine.resolve(request, write)).toMatchObject(changed);
    engine.setMode("plan");
    engine.approvePlan();
    expect(engine.isPlanApproved()).toBe(false);
  });

  it("只按实际变化升代，替换分类器保留已批计划，跨档保留已发布的会话授权", async () => {
    const service = createPermissionsService({
      mode: "plan", liveSettings: true, decider: { ask: async () => "deny" },
    });
    const { engine } = service;
    const child = createPermissionsService(engine);
    expect(engine.getRevision()).toBe(0);
    expect(engine.isPlanApproved()).toBe(false);
    service.approvePlan();
    engine.setMode("plan");
    engine.setClassifier(undefined);
    expect(child.engine.isPlanApproved()).toBe(true);
    expect(engine.getRevision()).toBe(0);
    expect((await child.engine.resolve(request, write)).via).toBe("ask");
    child.engine.setClassifier(alwaysAllow);
    engine.setClassifier(alwaysAllow);
    expect(engine.getRevision()).toBe(1);
    expect(engine.isPlanApproved()).toBe(true);
    expect((await engine.resolve(request, write)).via).toBe("classifier");
    engine.setClassifier(undefined);
    expect((await engine.resolve(request, write)).via).toBe("ask");
    engine.grantSession(resourceGrantKey(request.toolName, request.resource));
    engine.setMode("ask");
    expect(engine.isPlanApproved()).toBe(false);
    engine.setMode("plan");
    expect(engine.isPlanApproved()).toBe(false);
    expect(child.engine.getRevision()).toBe(4);
    expect((await engine.resolve(request, write)).via).toBe("planMode");
    service.approvePlan();
    expect((await engine.resolve(request, write)).via).toBe("sessionGrant");
  });

  it("外部或预审监听器消耗中止事件后仍能撤回本次判定", async () => {
    const run = new AbortController();
    run.signal.addEventListener("abort", (event) => event.stopImmediatePropagation(), { once: true });
    const started = deferred<AbortSignal>();
    const verdict = deferred<PermissionPrecheck>();
    const ask = vi.fn(async () => "allow" as const);
    const engine = new PermissionEngine({
      mode: "ask", liveSettings: true, decider: { ask },
      classifier: {
        ...alwaysAllow,
        classifyDetailed: (_input, signal) => {
          signal!.addEventListener("abort", (event) => event.stopImmediatePropagation(), { once: true });
          started.resolve(signal!);
          return verdict.promise;
        },
      },
    });
    const pending = engine.resolve(request, write, run.signal);
    const local = await started.promise;
    const outcome = vi.fn();
    void pending.then(outcome, outcome);
    run.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(local.aborted).toBe(true);
    expect(outcome).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "AbortError" }));
    expect(getEventListeners(run.signal, "abort")).toHaveLength(0);
    expect(getEventListeners(local, "abort")).toHaveLength(0);
    verdict.resolve({ decision: "ask", fallback: "undecided" });
    await Promise.resolve();
    expect(ask).not.toHaveBeenCalled();
  });

  it("分类器返回前同步切换设置，丢弃旧错误且不向人工升级", async () => {
    const ask = vi.fn(async () => "allow" as const);
    const engine = new PermissionEngine({
      mode: "ask", liveSettings: true, decider: { ask },
      classifier: {
        ...alwaysAllow,
        classifyDetailed: () => {
          engine.setClassifier(alwaysAllow);
          return Promise.reject(new Error("private failure"));
        },
      },
    });
    expect(await engine.resolve(request, write)).toMatchObject(changed);
    expect((await engine.resolve(request, write)).decision).toBe("allow");
    expect(ask).not.toHaveBeenCalled();
  });

  it("换档立即收起挂起询问，回到原档也不能复用迟到的会话授权", async () => {
    const run = new AbortController();
    const started = deferred<AbortSignal>();
    const answer = deferred<AskResponse>();
    const closed = vi.fn();
    const audit: PermissionAuditEntry[] = [];
    const { engine } = createPermissionsService({
      mode: "ask", liveSettings: true,
      decider: {
        ask: (_request, signal) => {
          signal?.addEventListener("abort", closed, { once: true });
          started.resolve(signal!);
          return answer.promise;
        },
      },
      audit: (entry) => audit.push(entry),
    });
    const pending = engine.resolveWithDenialNote(request, write, run.signal);
    const local = await started.promise;
    expect(local).not.toBe(run.signal);
    engine.setMode("ask");
    expect(local.aborted).toBe(false);
    engine.setMode("full");
    engine.setMode("ask");
    expect(local.aborted).toBe(true);
    expect(closed).toHaveBeenCalledOnce();
    expect(run.signal.aborted).toBe(false);
    expect(await pending).toMatchObject({ resolution: changed });
    expect(audit).toMatchObject([{ mode: "ask", resolution: changed }]);
    expect(getEventListeners(run.signal, "abort")).toHaveLength(0);
    answer.resolve("allowSession");
    expect((await engine.resolve(request, write)).via).toBe("ask");
    expect(audit).toHaveLength(2);
  });

  it("撤回等待时同步完成的人机应答不携带旧预审、私有附注或拒绝理由", async () => {
    const start = deferred<AbortSignal>();
    const audit: PermissionAuditEntry[] = [];
    const engine = new PermissionEngine({
      mode: "ask", liveSettings: true,
      classifier: {
        ...alwaysAllow,
        classifyDetailed: async () => ({ decision: "ask", fallback: "undecided", reason: "old suggestion" }),
      },
      decider: {
        ask: (_request, signal) => new Promise<AskDecision>((resolve) => {
          start.resolve(signal!);
          signal?.addEventListener("abort", () => resolve({ response: "deny", note: "private note" }), { once: true });
        }),
      },
      audit: (entry) => audit.push(entry),
    });
    const pending = engine.resolveWithDenialNote(request, write);
    const local = await start.promise;
    engine.setClassifier(undefined);
    expect(local.aborted).toBe(true);
    const result = await pending;
    expect(result).toMatchObject({ resolution: changed });
    expect(result.denialNote).toBeUndefined();
    expect(result.resolution.precheck).toBeUndefined();
    expect(JSON.stringify(audit)).not.toMatch(/old suggestion|private note/);
  });

  it.each(["detailed", "legacy"] as const)("替换分类器中止 %s 的等待，旧答复不能触发询问或授权", async (kind) => {
    const start = deferred<AbortSignal | undefined>();
    const result = deferred<{ decision: "allow"; reason: string }>();
    const ask = vi.fn(async () => "allow" as const);
    const old: PermissionClassifier = {
      classify: async () => { start.resolve(undefined); return result.promise; },
      ...(kind === "detailed" && {
        classifyDetailed: async (_input, signal): Promise<PermissionPrecheck> => {
          start.resolve(signal);
          return result.promise;
        },
      }),
    };
    const engine = new PermissionEngine({ mode: "ask", liveSettings: true, classifier: old, decider: { ask } });
    const pending = engine.resolve(request, write);
    const local = await start.promise;
    engine.setClassifier(old);
    if (kind === "detailed") expect(local?.aborted).toBe(false);
    engine.setClassifier(alwaysAllow);
    if (kind === "detailed") expect(local?.aborted).toBe(true);
    expect(await pending).toMatchObject(changed);
    result.resolve({ decision: "allow", reason: "late" });
    expect(await engine.resolve(request, write)).toMatchObject({ decision: "allow", reason: "Valid scope" });
    expect(ask).not.toHaveBeenCalled();
  });

  it("全权限也须经过资源验证，验证期间切档不进入旧管线，不回显迟到异常", async () => {
    const waiting = deferred<void>();
    const started = deferred<AbortSignal>();
    const audit: PermissionAuditEntry[] = [];
    const ask = vi.fn(async () => "allow" as const);
    const engine = new PermissionEngine({
      mode: "full", liveSettings: true, decider: { ask },
      validateResource: (_resource, signal) => { started.resolve(signal!); return waiting.promise; },
      audit: (entry) => audit.push(entry),
    });
    const pending = engine.resolve(request, write);
    const local = await started.promise;
    engine.setMode("ask");
    expect(local?.aborted).toBe(true);
    expect(await pending).toMatchObject(changed);
    waiting.reject(new Error("private resource"));
    await Promise.resolve();
    expect(ask).not.toHaveBeenCalled();
    expect(audit).toMatchObject([{ mode: "full", resolution: changed }]);
    expect(JSON.stringify(audit)).not.toContain("private resource");
  });

  it("静态调用保留原信号，换档仍使已排入微任务的应答失效", async () => {
    const run = new AbortController();
    const started = deferred<AbortSignal>();
    const answer = deferred<AskResponse>();
    const engine = new PermissionEngine({
      mode: "ask", decider: { ask: (_request, signal) => { started.resolve(signal!); return answer.promise; } },
    });
    const pending = engine.resolveWithDenialNote(request, write, run.signal);
    expect(await started.promise).toBe(run.signal);
    answer.resolve("allowSession");
    queueMicrotask(() => queueMicrotask(() => engine.setMode("plan")));
    expect((await pending).resolution).toMatchObject(changed);
    engine.setMode("ask");
    expect((await engine.resolve(request, write)).via).toBe("ask");
    expect(run.signal.aborted).toBe(false);
  });

  it("真正停止调用仍以 AbortError 结束，清理监听，不审计、不授予权限", async () => {
    const run = new AbortController();
    const started = deferred<AbortSignal>();
    const answer = deferred<AskResponse>();
    const audit = vi.fn();
    const engine = new PermissionEngine({
      mode: "ask", liveSettings: true, audit,
      decider: { ask: (_request, signal) => { started.resolve(signal!); return answer.promise; } },
    });
    const pending = engine.resolve(request, write, run.signal);
    const local = await started.promise;
    run.abort();
    engine.setMode("plan");
    expect(local?.aborted).toBe(true);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    answer.resolve("allowSession");
    expect(getEventListeners(run.signal, "abort")).toHaveLength(0);
    expect(audit).not.toHaveBeenCalled();
    engine.setMode("ask");
    expect((await engine.resolve(request, write)).via).toBe("ask");
  });

  it("已结束的请求释放监听，换档撤回同批挂起请求，撤回回调新建的请求使用新档", async () => {
    const run = new AbortController();
    const signals: AbortSignal[] = [];
    const both = deferred<void>();
    let reentrant: Promise<unknown> | undefined;
    const engine = new PermissionEngine({
      mode: "ask", liveSettings: true, decider: {
        ask: async (_request, signal) => {
          signals.push(signal!);
          if (signals.length === 1) return "allow";
          if (signals.length === 3) both.resolve();
          return new Promise<AskResponse>((resolve) => {
            signal?.addEventListener("abort", () => {
              reentrant ??= engine.resolve(request, write, run.signal);
              resolve("allowSession");
            }, { once: true });
          });
        },
      },
    });
    await engine.resolve(request, write, run.signal);
    expect(getEventListeners(run.signal, "abort")).toHaveLength(0);
    const pending = [engine.resolve(request, write, run.signal), engine.resolve(request, write, run.signal)];
    await both.promise;
    engine.setMode("plan");
    expect(signals.map((signal) => signal.aborted)).toEqual([false, true, true]);
    expect(await Promise.all(pending)).toMatchObject([changed, changed]);
    expect(await reentrant).toMatchObject({ decision: "deny", via: "planMode" });
    expect(getEventListeners(run.signal, "abort")).toHaveLength(0);
  });
});
