import { describe, expect, it, vi } from "vitest";
import {
  PermissionEngine,
  resourceGrantKey,
  type AskDecision,
  type AskResponse,
  type PermissionAuditEntry,
  type PermissionClassification,
  type PermissionRequest,
} from "@innocenceharness/harness-permissions";

const write = { readOnly: false, sideEffect: "paths" as const };

function writeRequest(scope = "src/a.ts"): PermissionRequest {
  return {
    toolName: "Write",
    resource: { action: "write", kind: "path", scope },
    args: { path: scope },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("permission lifecycle abort signal", () => {
  it("passes the exact run signal as the second ask argument", async () => {
    const controller = new AbortController();
    const seen: AbortSignal[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (_request, signal) => {
          seen.push(signal!);
          return "allow";
        },
      },
    });

    await engine.resolveWithDenialNote(writeRequest(), write, controller.signal);

    expect(seen).toEqual([controller.signal]);
    expect(seen[0]).toBe(controller.signal);
  });

  it("preserves one-argument ask arity when no signal is supplied", async () => {
    const arities: number[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (...args: [PermissionRequest, AbortSignal?]) => {
          arities.push(args.length);
          return "allow";
        },
      },
    });

    await engine.resolveWithDenialNote(writeRequest(), write);

    expect(arities).toEqual([1]);
  });

  it("does not call the decider after an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    let askCalls = 0;
    const audit: PermissionAuditEntry[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async () => {
          askCalls += 1;
          return "allow";
        },
      },
      audit: (entry) => audit.push(entry),
    });

    await expect(
      engine.resolveWithDenialNote(writeRequest(), write, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(askCalls).toBe(0);
    expect(audit).toEqual([]);
  });

  it("rejects with an AbortError as soon as an in-flight ask observes abort", async () => {
    const controller = new AbortController();
    const answer = deferred<AskResponse | AskDecision>();
    let askSignal: AbortSignal | undefined;
    const engine = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (_request, signal) => {
          askSignal = signal;
          return answer.promise;
        },
      },
    });

    const pending = engine.resolveWithDenialNote(writeRequest(), write, controller.signal);
    const rejection = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(askSignal).toBe(controller.signal));
    controller.abort();

    await rejection;
    answer.resolve("allow");
    expect(askSignal).toBe(controller.signal);
  });

  it.each(["allow", "allowSession"] as const)(
    "does not authorize an aborted %s answer",
    async (response) => {
      const controller = new AbortController();
      const answer = deferred<AskResponse | AskDecision>();
      const engine = new PermissionEngine({
        mode: "ask",
        decider: { ask: async () => answer.promise },
      });

      const pending = engine.resolveWithDenialNote(writeRequest(), write, controller.signal);
      const rejection = expect(pending).rejects.toMatchObject({ name: "AbortError" });
      controller.abort();
      answer.resolve(response);
      await rejection;

      const retry = await engine.resolveWithDenialNote(writeRequest(), write);
      expect(retry.resolution.via).toBe("ask");
    },
  );

  it("does not record an aborted denial answer in audit or recent denials", async () => {
    const controller = new AbortController();
    const answer = deferred<AskResponse | AskDecision>();
    const audit: PermissionAuditEntry[] = [];
    const recent: PermissionRequest[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: { ask: async () => answer.promise },
      audit: (entry) => audit.push(entry),
      classifier: {
        classify: async (input) => {
          recent.push(input.request);
          return undefined;
        },
      },
    });

    const pending = engine.resolveWithDenialNote(writeRequest(), write, controller.signal);
    const rejection = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    answer.resolve({ response: "deny", note: "aborted private note" });
    await rejection;

    const auditBeforeRetry = JSON.stringify(audit);
    await engine.resolveWithDenialNote(writeRequest("src/b.ts"), write);
    expect(auditBeforeRetry).toBe("[]");
    expect(recent).toHaveLength(1);
    expect(JSON.stringify(recent)).not.toContain("aborted private note");
  });

  it.each([
    ["no opinion", undefined],
    ["allow", { decision: "allow", reason: "classifier allowed" }],
  ] as const)("aborts a pending classifier with %s without a late ask or audit", async (_label, verdict) => {
    const controller = new AbortController();
    const classification = deferred<PermissionClassification | undefined>();
    let classifyStarted = false;
    let askCalls = 0;
    const audit: PermissionAuditEntry[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async () => {
          askCalls += 1;
          return "allow";
        },
      },
      audit: (entry) => audit.push(entry),
      classifier: {
        classify: async () => {
          classifyStarted = true;
          return classification.promise;
        },
      },
    });

    const pending = engine.resolveWithDenialNote(writeRequest(), write, controller.signal);
    const rejection = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(classifyStarted).toBe(true));
    controller.abort();
    classification.resolve(verdict);
    await rejection;
    await Promise.resolve();

    expect(askCalls).toBe(0);
    expect(audit).toEqual([]);
  });

  it("keeps the signal out of rules, requests, resolutions, audit and serialized copies", async () => {
    const controller = new AbortController();
    let ruleCall: unknown;
    let asked: PermissionRequest | undefined;
    const audit: PermissionAuditEntry[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (request) => {
          asked = request;
          return "allow";
        },
      },
      audit: (entry) => audit.push(entry),
    });
    engine.addRules([
      {
        name: "observe",
        match: (call) => {
          ruleCall = call;
          return "skip";
        },
      },
    ]);

    const result = await engine.resolveWithDenialNote(writeRequest(), write, controller.signal);

    expect(JSON.stringify(ruleCall)).not.toContain("signal");
    expect(Object.hasOwn(asked!, "signal")).toBe(false);
    expect(Object.hasOwn(result.resolution, "signal")).toBe(false);
    expect(JSON.stringify(audit)).not.toContain("signal");
    expect(JSON.stringify(result)).not.toContain("AbortSignal");
  });

  it("still propagates the signal when a session grant already resolves the call", async () => {
    const controller = new AbortController();
    let askCalls = 0;
    const engine = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async () => {
          askCalls += 1;
          return "allowSession";
        },
      },
    });
    const req = writeRequest();
    engine.grantSession(resourceGrantKey(req.toolName, req.resource));

    const resolution = await engine.resolve(req, write, controller.signal);

    expect(resolution).toMatchObject({ decision: "allow", via: "sessionGrant" });
    expect(askCalls).toBe(0);
  });
});
