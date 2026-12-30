import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPermissionsService, type AskResponse, type PermissionAuditEntry, type PermissionMode, type PermissionsService,
} from "@innocenceharness/harness-permissions";
import { createHooksWiring, HOOK_SETTLEMENT_GRACE_MS, type HookDefinition, type HooksWiring } from "../src";

const message = () => ({ role: "user" as const, parts: [{ type: "text" as const, text: "hello" }] });
const context = (signal = new AbortController().signal) => ({ provider: {} as never, scope: { sessionId: "s" }, signal });
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const command = "sync-draft --check";
const run = () => vi.fn(async () => ({ ok: true, output: "hook output" }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

function permissions(mode: PermissionMode, response: AskResponse = "deny") {
  const audit: PermissionAuditEntry[] = [];
  const ask = vi.fn(async () => response);
  const service = createPermissionsService({ mode, liveSettings: true, decider: { ask }, audit: (item) => audit.push(item) });
  return { service, engine: service.engine, audit, ask };
}

function question() {
  const started = deferred<AbortSignal>();
  const answer = deferred<AskResponse>();
  const service = createPermissionsService({
    mode: "ask", liveSettings: true, decider: { ask: (_request, signal) => {
      started.resolve(signal!);
      return answer.promise;
    } },
  });
  return { service, started: started.promise, finish: answer.resolve };
}

type Event = HookDefinition["event"];
async function fire(wiring: HooksWiring, event: Event, signal = new AbortController().signal) {
  if (event !== "sessionStart") await wiring.processor.process(message(), context());
  if (event === "sessionStop") return wiring.dispose();
  if (event === "turnEnd") {
    wiring.handleHarnessEvent({ type: "done", turns: 1 }, "s");
    return flush();
  }
  if (event === "preToolCall" || event === "postToolCall") {
    return wiring.middleware.execute({
      invocationId: "i", toolName: "Write", args: {}, signal, scope: { invocationId: "i", toolName: "Write" },
    }, async () => ({ content: "done" }));
  }
  return wiring.processor.process(message(), context(signal));
}

const prompt = (wiring: HooksWiring) => wiring.processor.process(message(), context());

afterEach(() => { vi.useRealTimers(); });

describe("钩子放行范围", () => {
  it.each(["auto", "full"] as const)("自动放行 %s 不跨计划档或后续明确拒绝", async (mode) => {
    const { service, engine, audit, ask } = permissions(mode);
    const runHook = run();
    const wiring = createHooksWiring({
      getWorkspaceRoot: () => "root", getPermissions: () => service, runner: { runHook },
      getHooksConfig: async () => [{ event: "userPromptSubmit", command }],
    });
    await fire(wiring, "userPromptSubmit");
    await prompt(wiring);
    expect(audit).toHaveLength(1);
    engine.setMode("plan");
    await prompt(wiring);
    engine.setMode("ask");
    await prompt(wiring);
    expect(runHook).toHaveBeenCalledTimes(2);
    expect(audit.map((item) => item.mode)).toEqual([mode, "plan", "ask"]);
    expect(ask).toHaveBeenCalledOnce();
  });

  it("会话授权按原引擎管线恢复，替换引擎和缺失权限服务不沿用旧缓存", async () => {
    const original = permissions("ask", "allowSession");
    const replacement = permissions("ask");
    let service: PermissionsService | undefined = original.service;
    const runHook = run();
    const wiring = createHooksWiring({
      getWorkspaceRoot: () => "root", getPermissions: () => service, runner: { runHook },
      getHooksConfig: async () => [{ event: "userPromptSubmit", command }],
    });
    await fire(wiring, "userPromptSubmit");
    original.engine.setMode("plan");
    await prompt(wiring);
    original.engine.setMode("ask");
    await prompt(wiring);
    service = undefined;
    await prompt(wiring);
    service = replacement.service;
    await prompt(wiring);
    expect(original.audit.map(({ resolution }) => resolution.via)).toEqual(["ask", "planMode", "sessionGrant"]);
    expect(replacement.ask).toHaveBeenCalledOnce();
    expect(runHook).toHaveBeenCalledTimes(2);
  });

  it("旧许可迟到且当前引擎已替换时既不执行也不污染新授权缓存", async () => {
    const first = question();
    const replacement = permissions("ask");
    let service = first.service;
    const runHook = run();
    const wiring = createHooksWiring({
      getWorkspaceRoot: () => "root", getPermissions: () => service, runner: { runHook },
      getHooksConfig: async () => [{ event: "userPromptSubmit", command }],
    });
    const pending = fire(wiring, "userPromptSubmit");
    await first.started;
    service = replacement.service;
    first.finish("allow");
    await pending;
    await prompt(wiring);
    expect(runHook).not.toHaveBeenCalled();
    expect(replacement.ask).toHaveBeenCalledOnce();
  });

  const faces = ["sessionStart", "userPromptSubmit", "preToolCall", "postToolCall", "turnEnd", "sessionStop"] as const;
  it.each(faces)("异步条件期间离开再回到原档也不能执行 %s", async (event) => {
    const { service, engine } = permissions("auto");
    const runHook = run();
    const started = deferred<void>();
    const decision = deferred<{ ok: boolean }>();
    const wiring = createHooksWiring({
      getWorkspaceRoot: () => "root", getPermissions: () => service, runner: { runHook },
      getHooksConfig: async () => [{ event, command, condition: "check the latest draft" }],
      conditionEvaluator: { evaluate: () => { started.resolve(); return decision.promise; } },
    });
    const pending = fire(wiring, event);
    await started.promise;
    engine.setMode("plan");
    engine.setMode("auto");
    decision.resolve({ ok: true });
    await pending;
    await flush();
    expect(runHook).not.toHaveBeenCalled();
  });

  it("等待条件期间换引擎，新引擎对同一命令的放行不能供旧调用使用", async () => {
    let { service } = permissions("auto");
    const runHook = run();
    const started = deferred<void>();
    const decision = deferred<{ ok: boolean }>();
    const wiring = createHooksWiring({
      getWorkspaceRoot: () => "root", getPermissions: () => service, runner: { runHook },
      getHooksConfig: async () => [{ event: "userPromptSubmit", command, condition: "only when ready" }],
      conditionEvaluator: {
        evaluate: vi.fn(async () => ({ ok: true })).mockImplementationOnce(() => {
          started.resolve();
          return decision.promise;
        }),
      },
    });
    const first = fire(wiring, "userPromptSubmit");
    await started.promise;
    service = permissions("auto").service;
    await prompt(wiring);
    decision.resolve({ ok: true });
    await first;
    expect(runHook).toHaveBeenCalledOnce();
  });
});

describe("钩子路由释放", () => {
  it("回合结束的挂起询问随路由退出被撤回，迟到同意和新事件均不能启动旧命令", async () => {
    const questionState = question();
    let service: PermissionsService | undefined = questionState.service;
    const runHook = run();
    const wiring = createHooksWiring({
      getWorkspaceRoot: () => "root", getPermissions: () => service, runner: { runHook },
      getHooksConfig: async () => [{ event: "turnEnd", command }],
    });
    await fire(wiring, "turnEnd");
    const local = await questionState.started;
    await wiring.dispose();
    service = undefined;
    questionState.finish("allow");
    await flush();
    expect(local.aborted).toBe(true);
    service = permissions("auto").service;
    wiring.handleHarnessEvent({ type: "done", turns: 2 }, "s");
    await flush();
    expect(runHook).not.toHaveBeenCalled();
  });

  it.each(["sessionStart", "userPromptSubmit", "preToolCall", "postToolCall"] as const)(
    "调用中止随即撤回 %s 询问，后续独立调用仍可执行", async (event) => {
      const { service, started, finish } = question();
      const runHook = run();
      const wiring = createHooksWiring({
        getWorkspaceRoot: () => "root", getPermissions: () => service, runner: { runHook },
        getHooksConfig: async () => [{ event, command }, { event: "sessionStop", command: "clean" }],
      });
      const stop = new AbortController();
      const pending = fire(wiring, event, stop.signal);
      const local = await started;
      stop.abort();
      finish("allowSession");
      if (event === "preToolCall") await expect(pending).rejects.toBe(stop.signal.reason);
      else await pending;
      expect(local.aborted).toBe(true);
      expect(runHook).not.toHaveBeenCalled();
      service.engine.setMode("auto");
      await wiring.dispose();
      expect(runHook).toHaveBeenCalledOnce();
    },
  );

  it("退出中止异步条件以及后续普通批次，保留独立的结束钩子", async () => {
    const { service } = permissions("full");
    const evaluator = deferred<AbortSignal>();
    const decision = deferred<{ ok: boolean }>();
    const runHook = run();
    const wiring = createHooksWiring({
      getWorkspaceRoot: () => "root", getPermissions: () => service, runner: { runHook },
      getHooksConfig: async () => [
        { event: "userPromptSubmit", command, condition: "check the latest draft" },
        { event: "sessionStop", command: "clean" },
      ],
      conditionEvaluator: { evaluate: ({ hook }) => { evaluator.resolve(hook.signal!); return decision.promise; } },
    });
    const pending = fire(wiring, "userPromptSubmit");
    const local = await evaluator.promise;
    await wiring.dispose();
    expect(local.aborted).toBe(true);
    decision.resolve({ ok: true });
    await pending;
    await prompt(wiring);
    expect(runHook).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: "clean" }), expect.anything());
  });

  it("结束钩子超过原有退出等待预算即撤销询问，不让迟到许可启动命令", async () => {
    vi.useFakeTimers();
    const { service, started, finish } = question();
    const runHook = run();
    const wiring = createHooksWiring({
      getWorkspaceRoot: () => "root", getPermissions: () => service, runner: { runHook },
      getHooksConfig: async () => [{ event: "sessionStop", command, timeoutMs: 10 }],
    });
    const disposed = wiring.dispose();
    const local = await started;
    await vi.advanceTimersByTimeAsync(HOOK_SETTLEMENT_GRACE_MS + 10);
    await disposed;
    expect(local.aborted).toBe(true);
    finish("allow");
    await vi.advanceTimersByTimeAsync(0);
    expect(runHook).not.toHaveBeenCalled();
  });

  it("退出期间仍使用当前权限引擎，换档撤回独立的结束询问", async () => {
    const { service, started, finish } = question();
    const runHook = run();
    const wiring = createHooksWiring({
      getWorkspaceRoot: () => "root", getPermissions: () => service, runner: { runHook },
      getHooksConfig: async () => [{ event: "sessionStop", command }],
    });
    const disposed = wiring.dispose();
    const local = await started;
    expect(local.aborted).toBe(false);
    service.engine.setMode("plan");
    expect(local.aborted).toBe(true);
    finish("allowSession");
    await disposed;
    expect(runHook).not.toHaveBeenCalled();
  });
});
