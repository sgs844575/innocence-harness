import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  PermissionVerdictRequest,
  PermissionVerdictResult,
  PermissionVerdictService,
} from "@innocenceharness/harness-ai-runtime";
import type {
  PermissionClassificationInput,
  PermissionClassifier,
  PermissionPrecheck,
} from "@innocenceharness/harness-permissions";
import {
  createPermissionClassifier,
  type PermissionClassifierOptions,
} from "../src/permission-classifier";

function input(scope = "cmd"): PermissionClassificationInput {
  return {
    request: {
      toolName: "Bash",
      resource: { action: "execute", kind: "command", scope },
      args: { command: scope, cwd: "repo" },
    },
    tool: { readOnly: false, sideEffect: "process" },
    recentDenials: [],
  };
}

function verdictService(behavior: (request: PermissionVerdictRequest) => unknown) {
  const requests: PermissionVerdictRequest[] = [];
  const service: PermissionVerdictService = {
    async classify(request) {
      requests.push(request);
      return (await behavior(request)) as PermissionVerdictResult;
    },
  };
  return { service, requests };
}

function validVerdict(decision: "allow" | "deny" = "allow", reason = "safe") {
  return { verdict: { decision, reason }, metadata: {} as never };
}

function makeClassifier(
  service: PermissionVerdictService,
  options: Partial<PermissionClassifierOptions> = {},
) {
  const model = vi.fn(async () => ({}) as never);
  const classifier = createPermissionClassifier({ model, verdictService: service, ...options });
  return { classifier, model };
}

function detailed(classifier: PermissionClassifier) {
  expect(classifier.classifyDetailed).toBeTypeOf("function");
  return classifier.classifyDetailed!.bind(classifier);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("permission classifier detailed precheck", () => {
  it.each(["allow", "deny"] as const)(
    "returns a fresh %s verdict and reuses its original reason on a cache hit",
    async (decision) => {
      let reason = `original ${decision}`;
      const { service, requests } = verdictService(() => validVerdict(decision, reason));
      const { classifier } = makeClassifier(service);

      const first = await detailed(classifier)(input());
      expect(first).toMatchObject({ decision, reason: `original ${decision}` });
      expect(first).not.toHaveProperty("cached", true);

      reason = "changed after the first verdict";
      const second = await detailed(classifier)(input());
      expect(second).toEqual({ decision, reason: `original ${decision}`, cached: true });
      expect(requests).toHaveLength(1);
    },
  );

  it("keeps legacy classify output unchanged while sharing the detailed cache", async () => {
    const { service, requests } = verdictService(() => validVerdict("allow", "legacy shape"));
    const { classifier } = makeClassifier(service);

    expect(await detailed(classifier)(input())).toMatchObject({
      decision: "allow",
      reason: "legacy shape",
    });
    expect(await classifier.classify(input())).toEqual({ decision: "allow", reason: "legacy shape" });
    expect(await detailed(classifier)(input())).toEqual({
      decision: "allow",
      reason: "legacy shape",
      cached: true,
    });
    expect(requests).toHaveLength(1);
  });

  it.each(["allow", "deny"] as const)(
    "rejects a whitespace-only %s reason before caching and preserves the next valid reason verbatim",
    async (decision) => {
      let calls = 0;
      const validReason = "  Valid original reason.\nKeep this spacing.  ";
      const { service, requests } = verdictService(() => {
        calls += 1;
        return calls === 1
          ? validVerdict(decision, " \t\n ")
          : validVerdict(decision, validReason);
      });
      const { classifier } = makeClassifier(service);
      const classifyDetailed = detailed(classifier);

      expect(await classifyDetailed(input())).toMatchObject({
        decision: "ask",
        fallback: "error",
      });
      const recovered = await classifyDetailed(input());
      expect(recovered).toEqual({ decision, reason: validReason });
      expect(recovered).not.toHaveProperty("cached", true);
      expect(requests).toHaveLength(2);
    },
  );

  it("sends the persistence-safe subject with denial summaries but without denial args or private notes", async () => {
    const source = input("write-report");
    source.recentDenials = [{
      toolName: "Bash",
      args: { command: "private command", env: { TOKEN: "private-token" } },
      resource: { action: "execute", kind: "command", scope: "private-command" },
      via: "ask",
      reason: "Rule denied.\n\nprivate note",
    }];
    const { service, requests } = verdictService(() => validVerdict("allow", "reviewed"));

    const result = await detailed(makeClassifier(service).classifier)(source);

    expect(result).toMatchObject({ decision: "allow", reason: "reviewed" });
    expect(requests[0]?.subject).toEqual({
      toolName: "Bash",
      resource: { action: "execute", kind: "command", scope: "write-report" },
      args: { command: "write-report", cwd: "repo" },
      readOnly: false,
      sideEffect: "process",
      recentDenials: [{
        toolName: "Bash",
        resource: { action: "execute", kind: "command", scope: "private-command" },
        via: "ask",
        reason: "Rule denied.\n\nprivate note",
      }],
    });
    const serialized = JSON.stringify(requests[0]?.subject);
    expect(serialized).not.toContain("private-token");
    expect(serialized).not.toContain("private command");
  });

  it.each([
    { label: "readOnly", patch: { tool: { readOnly: true, sideEffect: "process" as const } } },
    { label: "sideEffect", patch: { tool: { readOnly: false, sideEffect: "network" as const } } },
    {
      label: "recent denial summary",
      patch: {
        recentDenials: [{
          toolName: "Bash",
          args: { command: "prior" },
          resource: { action: "execute", kind: "command", scope: "prior" },
          via: "ask",
          reason: "prior denial",
        }],
      },
    },
    { label: "request args", patch: {
      request: {
        ...input().request,
        args: { command: "cmd", cwd: "other" },
      },
    } },
    { label: "request path", patch: {
      request: {
        ...input().request,
        resource: { action: "execute", kind: "command", scope: "other" },
      },
    } },
  ])("does not reuse a cached verdict when $label changes", async ({ patch }) => {
    const { service, requests } = verdictService(() => validVerdict("allow", "safe"));
    const { classifier, model } = makeClassifier(service);
    const classifyDetailed = detailed(classifier);

    await classifyDetailed(input());
    const changed = { ...input(), ...patch } as PermissionClassificationInput;
    const second = await classifyDetailed(changed);

    expect(second).toMatchObject({ decision: "allow", reason: "safe" });
    expect(second).not.toHaveProperty("cached", true);
    expect(requests).toHaveLength(2);
    expect(model).toHaveBeenCalledTimes(2);
  });

  it("ignores denial args and key-order changes in the cache key while binding the actual denial reason", async () => {
    const firstInput = input();
    firstInput.recentDenials = [{
      toolName: "Bash",
      args: { command: "first private args" },
      resource: { action: "execute", kind: "command", scope: "prior" },
      via: "ask",
      reason: "Rule denied.\n\nfirst private note",
    }];
    const secondInput: PermissionClassificationInput = {
      ...firstInput,
      request: {
        ...firstInput.request,
        args: { cwd: "repo", command: "cmd" },
      },
      recentDenials: [{
        toolName: "Bash",
        args: { command: "second private args" },
        resource: { scope: "prior", kind: "command", action: "execute" },
        via: "ask",
        reason: "Rule denied.\n\nfirst private note",
      }],
    };
    const { service, requests } = verdictService(() => validVerdict("allow", "safe"));
    const { classifier, model } = makeClassifier(service);
    const classifyDetailed = detailed(classifier);

    await classifyDetailed(firstInput);
    const second = await classifyDetailed(secondInput);

    expect(second).toEqual({ decision: "allow", reason: "safe", cached: true });
    expect(requests).toHaveLength(1);
    expect(model).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: "tool name", patch: { request: { ...input().request, toolName: "Write" } } },
    { label: "denial reason", patch: {
      recentDenials: [{
        toolName: "Bash",
        args: { command: "prior" },
        resource: { action: "execute", kind: "command", scope: "prior" },
        via: "ask",
        reason: "different denial reason",
      }],
    } },
  ])("does not reuse a cached verdict when the $label changes", async ({ patch }) => {
    const firstInput = input();
    firstInput.recentDenials = [{
      toolName: "Bash",
      args: { command: "prior" },
      resource: { action: "execute", kind: "command", scope: "prior" },
      via: "ask",
      reason: "prior denial",
    }];
    const { service, requests } = verdictService(() => validVerdict("allow", "safe"));
    const { classifier, model } = makeClassifier(service);
    const classifyDetailed = detailed(classifier);

    await classifyDetailed(firstInput);
    const second = await classifyDetailed({ ...firstInput, ...patch } as PermissionClassificationInput);

    expect(second).not.toHaveProperty("cached", true);
    expect(requests).toHaveLength(2);
    expect(model).toHaveBeenCalledTimes(2);
  });

  it("uses the default 20-second total budget across model resolution and the verdict service", async () => {
    vi.useFakeTimers();
    let resolveModel!: (model: never) => void;
    const model = vi.fn(() => new Promise<never>((resolve) => { resolveModel = resolve; }));
    const { service, requests } = verdictService(() => validVerdict("allow", "too late"));
    const classifier = createPermissionClassifier({ model, verdictService: service });

    const pending = detailed(classifier)(input());
    await vi.advanceTimersByTimeAsync(19_999);
    expect(requests).toEqual([]);
    let settled = false;
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({ decision: "ask", fallback: "timeout" });
    resolveModel({} as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toEqual([]);
  });

  it("enforces one total budget when model resolution consumes part of a custom timeout", async () => {
    vi.useFakeTimers();
    let resolveModel!: (model: never) => void;
    const model = vi.fn(() => new Promise<never>((resolve) => { resolveModel = resolve; }));
    const { service, requests } = verdictService((request) => new Promise((_, reject) => {
      request.signal?.addEventListener("abort", () => reject(new Error("late failure")), { once: true });
    }));
    const classifier = createPermissionClassifier({ model, verdictService: service, timeoutMs: 100 });

    const pending = detailed(classifier)(input());
    await vi.advanceTimersByTimeAsync(40);
    resolveModel({} as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(59);
    let settled = false;
    void pending.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await pending).toMatchObject({ decision: "ask", fallback: "timeout" });
    expect(requests[0]?.signal?.aborted).toBe(true);
  });

  it("reports an ask verdict as undecided without caching it", async () => {
    const { service, requests } = verdictService(() => ({
      verdict: { decision: "ask", reason: "borderline scope" },
      metadata: {} as never,
    }));
    const { classifier } = makeClassifier(service);
    const classifyDetailed = detailed(classifier);

    const expected: PermissionPrecheck = {
      decision: "ask",
      fallback: "undecided",
      reason: "borderline scope",
    };
    expect(await classifyDetailed(input())).toEqual(expected);
    expect(await classifyDetailed(input())).toEqual(expected);
    expect(requests).toHaveLength(2);
  });

  it.each([
    { label: "Error object", failure: new Error("raw provider credential=secret") },
    { label: "non-Error rejection", failure: "raw provider credential=secret" },
  ])("does not cache or disclose a $label", async ({ failure }) => {
    let fail = true;
    const raw = "raw provider credential=secret";
    const { service, requests } = verdictService(() => {
      if (fail) throw failure;
      return validVerdict("allow", "recovered");
    });
    const logs: unknown[] = [];
    const { classifier } = makeClassifier(service, {
      log: (level, message, data) => logs.push({ level, message, data }),
    });
    const classifyDetailed = detailed(classifier);

    const first = await classifyDetailed(input());
    expect(first).toMatchObject({ decision: "ask", fallback: "error" });
    expect(first).not.toHaveProperty("cached", true);
    expect(JSON.stringify(first)).not.toContain(raw);
    expect(JSON.stringify(logs)).not.toContain(raw);

    fail = false;
    expect(await classifyDetailed(input())).toMatchObject({ decision: "allow", reason: "recovered" });
    expect(requests).toHaveLength(2);
  });

  it("aborts model work on timeout, reports timeout, and does not cache it", async () => {
    vi.useFakeTimers();
    const raw = "late provider payload credential=secret";
    let calls = 0;
    const { service, requests } = verdictService((request) => {
      calls += 1;
      if (calls > 1) return validVerdict("allow", "after timeout");
      return new Promise((_, reject) => {
        if (request.signal?.aborted) reject(new Error(raw));
        else request.signal?.addEventListener("abort", () => reject(new Error(raw)), { once: true });
      });
    });
    const { classifier } = makeClassifier(service, { timeoutMs: 10 });
    const classifyDetailed = detailed(classifier);

    const pending = classifyDetailed(input());
    await vi.advanceTimersByTimeAsync(10);
    const first = await pending;
    expect(first).toMatchObject({ decision: "ask", fallback: "timeout" });
    expect(first).not.toHaveProperty("cached", true);
    expect(requests[0]?.signal?.aborted).toBe(true);
    expect(JSON.stringify(first)).not.toContain(raw);

    expect(await classifyDetailed(input())).toMatchObject({
      decision: "allow",
      reason: "after timeout",
    });
    expect(requests).toHaveLength(2);
  });

  it.each<[string, unknown]>([
    ["missing result", undefined],
    ["missing verdict", { metadata: {} }],
    ["invalid decision", { verdict: { decision: "maybe", reason: "bad" }, metadata: {} }],
    ["missing reason", { verdict: { decision: "allow" }, metadata: {} }],
    ["empty reason", { verdict: { decision: "allow", reason: "" }, metadata: {} }],
    ["non-string reason", { verdict: { decision: "allow", reason: 42 }, metadata: {} }],
  ])("does not cache a %s", async (_label, malformed) => {
    let calls = 0;
    const { service, requests } = verdictService(() => {
      calls += 1;
      return calls === 1 ? malformed : validVerdict("allow", "valid retry");
    });
    const { classifier } = makeClassifier(service);
    const classifyDetailed = detailed(classifier);

    const first = await classifyDetailed(input());
    expect(first).toMatchObject({ decision: "ask", fallback: "error" });
    expect(first).not.toHaveProperty("cached", true);
    expect(await classifyDetailed(input())).toMatchObject({
      decision: "allow",
      reason: "valid retry",
    });
    expect(requests).toHaveLength(2);
  });

  it("stops pending model work when the caller aborts", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let abortObserved = false;
    const { service, requests } = verdictService((request) => new Promise((resolve) => {
      request.signal?.addEventListener("abort", () => {
        abortObserved = true;
        resolve(validVerdict("allow", "late allow"));
      }, { once: true });
    }));
    const { classifier } = makeClassifier(service, { timeoutMs: 10 });

    const pending = detailed(classifier)(input(), controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toHaveLength(1);
    controller.abort();
    await vi.advanceTimersByTimeAsync(10);

    expect(await pending).toMatchObject({ decision: "ask", fallback: "error" });
    expect(abortObserved).toBe(true);
    expect(requests[0]?.signal?.aborted).toBe(true);
  });

  it("does not invoke the verdict service when the model resolves after timeout", async () => {
    vi.useFakeTimers();
    let resolveModel!: (model: never) => void;
    const model = vi.fn(() => new Promise<never>((resolve) => { resolveModel = resolve; }));
    const { service, requests } = verdictService(() => validVerdict("allow", "too late"));
    const classifier = createPermissionClassifier({ model, verdictService: service, timeoutMs: 10 });

    const pending = detailed(classifier)(input());
    await vi.advanceTimersByTimeAsync(10);
    expect(await pending).toMatchObject({ decision: "ask", fallback: "timeout" });

    resolveModel({} as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toEqual([]);
  });

  it("does not invoke the verdict service when the model resolves after caller abort", async () => {
    vi.useFakeTimers();
    let resolveModel!: (model: never) => void;
    const model = vi.fn(() => new Promise<never>((resolve) => { resolveModel = resolve; }));
    const { service, requests } = verdictService(() => validVerdict("allow", "too late"));
    const classifier = createPermissionClassifier({ model, verdictService: service });
    const controller = new AbortController();

    const pending = detailed(classifier)(input(), controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(await pending).toMatchObject({ decision: "ask", fallback: "error" });

    resolveModel({} as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(requests).toEqual([]);
  });

  it("does not resolve a model or start service work for an already-aborted signal", async () => {
    const controller = new AbortController();
    const raw = "abort credential=secret";
    controller.abort(new Error(raw));
    const { service, requests } = verdictService(() => validVerdict());
    const { classifier, model } = makeClassifier(service);
    await classifier.classify(input("warm"));

    const result = await detailed(classifier)(input("warm"), controller.signal);
    expect(result).toMatchObject({ decision: "ask", fallback: "error" });
    expect(model).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(raw);
  });
});
