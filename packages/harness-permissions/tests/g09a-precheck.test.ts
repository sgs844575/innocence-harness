import { describe, expect, expectTypeOf, it, vi } from "vitest";
import {
  PermissionEngine,
  type AskResponse,
  type PermissionAuditEntry,
  type PermissionClassification,
  type PermissionClassificationInput,
  type PermissionClassifier,
  type PermissionDecider,
  type PermissionPrecheck,
  type PermissionRequest,
  type PermissionResolution,
} from "@innocenceharness/harness-permissions";

const write = { readOnly: false, sideEffect: "paths" as const };
const read = { readOnly: true, sideEffect: "none" as const };

function writeRequest(scope = "src/a.ts", args: Record<string, unknown> = { path: scope }): PermissionRequest {
  return {
    toolName: "Write",
    resource: { action: "write", kind: "path", scope },
    args,
  };
}

function planRequest(): PermissionRequest {
  return {
    toolName: "plan_submit",
    resource: { action: "submit", kind: "plan", scope: "session" },
    args: { plan: "Write the implementation plan" },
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

function recordingDecider(answer: AskResponse) {
  const requests: PermissionRequest[] = [];
  const arities: number[] = [];
  const decider: PermissionDecider = {
    async ask(...args: [PermissionRequest, AbortSignal?]) {
      arities.push(args.length);
      requests.push(args[0]);
      return answer;
    },
  };
  return { requests, arities, decider };
}

async function flushAsyncWork(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("G-09a WP1 detailed precheck contracts", () => {
  it("exports the additive detailed-precheck result and fallback types", () => {
    expectTypeOf<PermissionPrecheck>().toEqualTypeOf<
      | { decision: "allow" | "deny"; reason: string; cached?: boolean }
      | { decision: "ask"; fallback: "undecided" | "timeout" | "error"; reason?: string }
    >();
    expectTypeOf<PermissionRequest["precheck"]>().toEqualTypeOf<PermissionPrecheck | undefined>();
    expectTypeOf<PermissionResolution["precheck"]>().toEqualTypeOf<PermissionPrecheck | undefined>();
    expectTypeOf<PermissionClassificationInput["request"]["precheck"]>().toEqualTypeOf<
      PermissionPrecheck | undefined
    >();
    expectTypeOf<NonNullable<PermissionClassifier["classify"]>>().toEqualTypeOf<
      (input: PermissionClassificationInput) => Promise<PermissionClassification | undefined>
    >();
    expectTypeOf<NonNullable<PermissionClassifier["classifyDetailed"]>>().toEqualTypeOf<
      (
        input: PermissionClassificationInput,
        signal?: AbortSignal,
      ) => Promise<PermissionPrecheck>
    >();
    expectTypeOf<NonNullable<PermissionClassifier["classify"]>>().returns.toEqualTypeOf<
      Promise<PermissionClassification | undefined>
    >();
  });

  it("prefers a detailed allow verdict over the legacy classifier", async () => {
    const classify = vi.fn(async () => ({ decision: "deny" as const, reason: "legacy deny" }));
    const classifyDetailed = vi.fn(async () => ({
      decision: "allow" as const,
      reason: "The write is reversible and within the requested scope.",
    }));
    const { decider, requests } = recordingDecider("deny");
    const engine = new PermissionEngine({
      mode: "ask",
      decider,
      classifier: { classify, classifyDetailed },
    });

    const resolution = await engine.resolve(writeRequest(), write);

    expect(classifyDetailed).toHaveBeenCalledTimes(1);
    expect(classify).not.toHaveBeenCalled();
    expect(resolution).toEqual({
      decision: "allow",
      via: "classifier",
      reason: "The write is reversible and within the requested scope.",
      reasonCode: "classifier",
      precheck: {
        decision: "allow",
        reason: "The write is reversible and within the requested scope.",
      },
    });
    expect(requests).toEqual([]);
  });

  it("prefers a detailed deny verdict over the legacy classifier", async () => {
    const classify = vi.fn(async () => ({ decision: "allow" as const, reason: "legacy allow" }));
    const classifyDetailed = vi.fn(async () => ({
      decision: "deny" as const,
      reason: "Deleting the build output is outside the requested scope.",
    }));
    const { decider, requests } = recordingDecider("allow");
    const engine = new PermissionEngine({
      mode: "ask",
      decider,
      classifier: { classify, classifyDetailed },
    });

    const resolution = await engine.resolve(writeRequest(), write);

    expect(classifyDetailed).toHaveBeenCalledTimes(1);
    expect(classify).not.toHaveBeenCalled();
    expect(resolution).toMatchObject({
      decision: "deny",
      via: "classifier",
      reasonCode: "classifier",
      precheck: {
        decision: "deny",
        reason: "Deleting the build output is outside the requested scope.",
      },
    });
    expect(requests).toEqual([]);
  });

  it.each([
    ["allow", false],
    ["allow", true],
    ["deny", false],
    ["deny", true],
  ] as const)("preserves a detailed %s verdict with cached=%s unchanged", async (decision, cached) => {
    const precheck: PermissionPrecheck = { decision, reason: "The change is reversible.", cached };
    const engine = new PermissionEngine({
      mode: "ask",
      decider: recordingDecider("allow").decider,
      classifier: { classify: async () => undefined, classifyDetailed: async () => precheck },
    });

    const resolution = await engine.resolve(writeRequest(), write);

    expect(resolution.precheck).toEqual(precheck);
    expect(resolution.reason).toBe(precheck.reason);
    expect(resolution.decision).toBe(decision);
  });

  it("passes a fresh classifier copy without precheck or correlation ids and never mutates the request", async () => {
    const req: PermissionRequest = {
      ...writeRequest("src/a.ts", { command: "private-token" }),
      toolCallId: "call-correlation-1",
      invocationId: "child-invocation-1",
      origin: { kind: "subagent", childId: "child-1" },
      precheck: {
        decision: "ask",
        fallback: "undecided",
        reason: "The previous review could not decide.",
      },
    };
    const before = JSON.stringify(req);
    const classified: PermissionClassificationInput[] = [];
    const asked: PermissionRequest[] = [];
    const audit: PermissionAuditEntry[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (request) => {
          asked.push(request);
          return "allow";
        },
      },
      audit: (entry) => audit.push(entry),
      classifier: {
        classify: async () => undefined,
        classifyDetailed: async (input) => {
          classified.push(input);
          return { decision: "ask", fallback: "undecided", reason: "Still undecided." };
        },
      },
    });

    await engine.resolveWithDenialNote(req, write);

    const snapshot = classified[0]?.request;
    expect(snapshot).toBeDefined();
    if (!snapshot) throw new Error("Expected the detailed classifier to receive a request snapshot");
    expect(Object.hasOwn(snapshot, "precheck")).toBe(false);
    expect(Object.hasOwn(snapshot, "toolCallId")).toBe(false);
    expect(Object.hasOwn(snapshot, "invocationId")).toBe(false);
    expect(snapshot.args).toEqual(req.args);
    expect(snapshot.resource).toEqual(req.resource);
    expect(snapshot.origin).toEqual(req.origin);
    expect(JSON.stringify(req)).toBe(before);
    expect(asked[0]).not.toBe(req);
    expect(asked[0]?.toolCallId).toBe("call-correlation-1");
    expect(asked[0]?.invocationId).toBe("child-invocation-1");
    expect(asked[0]?.precheck).toEqual({ decision: "ask", fallback: "undecided", reason: "Still undecided." });
    expect(audit[0]?.request).toBe(req);
    expect(JSON.stringify(audit[0]?.request.precheck)).not.toContain("private-token");
  });

  it.each(["undecided", "timeout", "error"] as const)(
    "keeps a detailed %s fallback on the fresh ask request and matching resolution",
    async (fallback) => {
      const precheck: PermissionPrecheck = {
        decision: "ask",
        fallback,
        reason: "The precheck could not decide whether this write is in scope.",
      };
      const asked: PermissionRequest[] = [];
      const audit: PermissionAuditEntry[] = [];
      const engine = new PermissionEngine({
        mode: "ask",
        decider: {
          ask: async (request) => {
            asked.push(request);
            return "allow";
          },
        },
        audit: (entry) => audit.push(entry),
        classifier: { classify: async () => undefined, classifyDetailed: async () => precheck },
      });

      const resolution = await engine.resolve(writeRequest(), write);

      expect(asked[0]?.precheck).toEqual(precheck);
      expect(resolution).toEqual({
        decision: "allow",
        via: "ask",
        reason: "用户本次允许",
        reasonCode: "ask",
        precheck,
      });
      expect(audit[0]?.resolution).toEqual(resolution);
    },
  );

  it.each(["allow", "allowSession", "deny"] as const)(
    "keeps precheck escalation separate from an explicit %s answer and its private note",
    async (response) => {
      const note = "Keep the existing release notes untouched.";
      const precheck: PermissionPrecheck = {
        decision: "ask",
        fallback: "error",
        reason: "The precheck service returned no parseable verdict.",
      };
      const audit: PermissionAuditEntry[] = [];
      const engine = new PermissionEngine({
        mode: "ask",
        decider: {
          ask: async (): Promise<AskResponse | { response: AskResponse; note?: string }> => ({
            response,
            note,
          }),
        },
        audit: (entry) => audit.push(entry),
        classifier: { classify: async () => undefined, classifyDetailed: async () => precheck },
      });

      const detailed = await engine.resolveWithDenialNote(writeRequest(), write);

      expect(detailed.resolution.precheck).toEqual(precheck);
      expect(detailed.resolution.decision).toBe(response === "deny" ? "deny" : "allow");
      expect(detailed.resolution.via).toBe("ask");
      expect(detailed.resolution.reason).toBe(
        response === "deny"
          ? "用户拒绝"
          : response === "allowSession"
            ? "用户允许（会话内 src/a.ts）"
            : "用户本次允许",
      );
      expect(detailed.resolution.reasonCode).toBe(response === "deny" ? "askDenied" : "ask");
      expect(JSON.stringify(detailed.resolution)).not.toContain(note);
      expect(JSON.stringify(audit)).not.toContain(note);
      if (response === "deny") expect(detailed.denialNote).toBe(note);
      else expect(Object.hasOwn(detailed, "denialNote")).toBe(false);
    },
  );

  it("uses an explicit detailed ask verdict without inventing a fallback reason", async () => {
    const precheck: PermissionPrecheck = {
      decision: "ask",
      fallback: "undecided",
      reason: "The change may affect an unrelated subsystem.",
    };
    const { decider, requests } = recordingDecider("deny");
    const engine = new PermissionEngine({
      mode: "ask",
      decider,
      classifier: { classify: async () => undefined, classifyDetailed: async () => precheck },
    });

    const resolution = await engine.resolve(writeRequest(), write);

    expect(resolution).toMatchObject({ decision: "deny", via: "ask", reasonCode: "askDenied", precheck });
    expect(requests).toHaveLength(1);
  });

  it.each(["undecided", "timeout", "error"] as const)(
    "normalizes an invalid %s fallback payload to an undecided escalation",
    async (fallback) => {
      const malformed = {
        decision: "ask",
        fallback,
        reason: { text: "This must never become a display reason." },
      };
      const audit: PermissionAuditEntry[] = [];
      const engine = new PermissionEngine({
        mode: "ask",
        decider: recordingDecider("allow").decider,
        audit: (entry) => audit.push(entry),
        classifier: {
          classify: async () => undefined,
          classifyDetailed: async () => malformed as unknown as PermissionPrecheck,
        },
      });

      const resolution = await engine.resolve(writeRequest(), write);

      expect(resolution).toMatchObject({
        decision: "allow",
        via: "ask",
        precheck: { decision: "ask", fallback: "undecided" },
      });
      expect(Object.hasOwn(resolution.precheck!, "reason")).toBe(false);
      expect(JSON.stringify(audit)).not.toContain("This must never become a display reason.");
    },
  );

  it.each([
    ["invalid decision", { decision: "approve", reason: "Not a supported verdict." }],
    ["blank allow reason", { decision: "allow", reason: " \n\t" }],
    ["blank deny reason", { decision: "deny", reason: "" }],
    ["invalid fallback", { decision: "ask", fallback: "manual" }],
    ["null verdict", null],
  ])("normalizes %s to an undecided escalation", async (_label, malformed) => {
    const audit: PermissionAuditEntry[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: recordingDecider("allow").decider,
      audit: (entry) => audit.push(entry),
      classifier: {
        classify: async () => undefined,
        classifyDetailed: async () => malformed as unknown as PermissionPrecheck,
      },
    });

    const resolution = await engine.resolve(writeRequest(), write);

    expect(resolution).toMatchObject({
      decision: "allow",
      via: "ask",
      precheck: { decision: "ask", fallback: "undecided" },
    });
    expect(Object.hasOwn(resolution.precheck!, "reason")).toBe(false);
  });

  it("does not fall back to legacy classify after a detailed classifier throws", async () => {
    const classify = vi.fn(async () => ({ decision: "allow" as const, reason: "legacy allow" }));
    const { decider, requests } = recordingDecider("allow");
    const engine = new PermissionEngine({
      mode: "ask",
      decider,
      classifier: {
        classify,
        classifyDetailed: async () => {
          throw new Error("provider unavailable");
        },
      },
    });

    const resolution = await engine.resolve(writeRequest(), write);

    expect(classify).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(resolution).toMatchObject({
      decision: "allow",
      via: "ask",
      precheck: { decision: "ask", fallback: "error" },
    });
    expect(Object.hasOwn(resolution.precheck!, "reason")).toBe(false);
  });

  it("normalizes an undefined detailed result to undecided without calling legacy classify", async () => {
    const classify = vi.fn(async () => ({ decision: "allow" as const, reason: "legacy allow" }));
    const { decider, requests } = recordingDecider("deny");
    const engine = new PermissionEngine({
      mode: "ask",
      decider,
      classifier: {
        classify,
        classifyDetailed: async () => undefined as unknown as PermissionPrecheck,
      },
    });

    const resolution = await engine.resolve(writeRequest(), write);

    expect(classify).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(resolution).toMatchObject({
      decision: "deny",
      via: "ask",
      precheck: { decision: "ask", fallback: "undecided" },
    });
  });

  it("does not expose the raw detailed-classifier error in precheck or audit", async () => {
    const raw = "credential=secret-value endpoint=/private/model";
    const audit: PermissionAuditEntry[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: recordingDecider("deny").decider,
      audit: (entry) => audit.push(entry),
      classifier: {
        classify: async () => undefined,
        classifyDetailed: async () => {
          throw new Error(raw);
        },
      },
    });

    const resolution = await engine.resolve(writeRequest(), write);

    expect(resolution.precheck).toEqual({ decision: "ask", fallback: "error" });
    expect(JSON.stringify(resolution)).not.toContain(raw);
    expect(JSON.stringify(audit)).not.toContain(raw);
  });

  it("passes the run signal as the second detailed-classifier argument", async () => {
    const controller = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: recordingDecider("allow").decider,
      classifier: {
        classify: async () => undefined,
        classifyDetailed: async (_input, signal) => {
          seen.push(signal);
          return { decision: "ask", fallback: "undecided" };
        },
      },
    });

    await engine.resolve(writeRequest(), write, controller.signal);

    expect(seen).toEqual([controller.signal]);
    expect(seen[0]).toBe(controller.signal);
  });

  it("preserves one-argument detailed-classifier arity when no signal is supplied", async () => {
    const arities: number[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: recordingDecider("allow").decider,
      classifier: {
        classify: async () => undefined,
        classifyDetailed: async (...args: [PermissionClassificationInput, AbortSignal?]) => {
          arities.push(args.length);
          return { decision: "ask", fallback: "undecided" };
        },
      },
    });

    await engine.resolve(writeRequest(), write);

    expect(arities).toEqual([1]);
  });

  it("aborts a pending detailed precheck without a late ask or audit", async () => {
    const controller = new AbortController();
    const pendingPrecheck = deferred<PermissionPrecheck>();
    const classifyDetailed = vi.fn(async () => pendingPrecheck.promise);
    const { decider, requests } = recordingDecider("allow");
    const audit: PermissionAuditEntry[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider,
      audit: (entry) => audit.push(entry),
      classifier: { classify: async () => undefined, classifyDetailed },
    });

    const pending = engine.resolveWithDenialNote(writeRequest(), write, controller.signal);
    await vi.waitFor(() => expect(classifyDetailed).toHaveBeenCalledTimes(1));
    controller.abort();
    pendingPrecheck.resolve({ decision: "allow", reason: "A late allow must not authorize." });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await flushAsyncWork();

    expect(requests).toEqual([]);
    expect(audit).toEqual([]);
  });

  it("does not start a detailed precheck or ask for an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const classifyDetailed = vi.fn(async () => ({ decision: "allow" as const, reason: "late" }));
    const { decider, requests } = recordingDecider("allow");
    const audit: PermissionAuditEntry[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider,
      audit: (entry) => audit.push(entry),
      classifier: { classify: async () => undefined, classifyDetailed },
    });

    await expect(
      engine.resolveWithDenialNote(writeRequest(), write, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(classifyDetailed).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
    expect(audit).toEqual([]);
  });

  it.each([
    ["full mode", "full", "fullMode", false],
    ["auto mode", "auto", "autoMode", false],
    ["session grant", "ask", "sessionGrant", false],
    ["allow rule", "ask", "allowRule", true],
    ["deny rule", "ask", "denyRule", true],
  ] as const)("does not precheck behind a %s short-circuit", async (_label, mode, via, addRule) => {
    const classifyDetailed = vi.fn(async () => ({ decision: "allow" as const, reason: "must not run" }));
    const { decider, requests } = recordingDecider("deny");
    const engine = new PermissionEngine({
      mode,
      decider,
      classifier: { classify: async () => undefined, classifyDetailed },
    });
    if (addRule) {
      engine.addRules([{ name: via, match: () => (via === "denyRule" ? "deny" : "allow") }]);
    }
    if (via === "sessionGrant") {
      engine.grantSession("Write\u0000write\u0000path\u0000src/a.ts");
    }

    const resolution = await engine.resolve(writeRequest(), write);

    expect(resolution.via).toBe(via);
    expect(classifyDetailed).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it("does not precheck a plan-mode submission", async () => {
    const classifyDetailed = vi.fn(async () => ({ decision: "allow" as const, reason: "must not run" }));
    const { decider, requests } = recordingDecider("deny");
    const engine = new PermissionEngine({
      mode: "plan",
      decider,
      classifier: { classify: async () => undefined, classifyDetailed },
    });

    const resolution = await engine.resolve(planRequest(), read);

    expect(resolution).toMatchObject({ decision: "deny", via: "ask" });
    expect(classifyDetailed).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(requests[0]?.resource.kind).toBe("plan");
  });

  it("keeps an allow rule ahead of detailed precheck in plan mode", async () => {
    const classifyDetailed = vi.fn(async () => ({ decision: "allow" as const, reason: "must not run" }));
    const { decider, requests } = recordingDecider("deny");
    const engine = new PermissionEngine({
      mode: "plan",
      decider,
      classifier: { classify: async () => undefined, classifyDetailed },
    });
    engine.approvePlan();
    engine.addRules([{ name: "allow read", match: (call) => (call.toolName === "Write" ? "allow" : "skip") }]);

    const resolution = await engine.resolve(writeRequest(), read);
    expect(resolution).toMatchObject({ decision: "allow", via: "allowRule" });
    expect(classifyDetailed).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it("does not precheck a write hard-denied by an unapproved plan", async () => {
    const classifyDetailed = vi.fn(async () => ({ decision: "allow" as const, reason: "must not run" }));
    const { decider, requests } = recordingDecider("allow");
    const engine = new PermissionEngine({
      mode: "plan",
      decider,
      classifier: { classify: async () => undefined, classifyDetailed },
    });

    const resolution = await engine.resolve(writeRequest(), write);

    expect(resolution).toMatchObject({ decision: "deny", via: "planMode" });
    expect(classifyDetailed).not.toHaveBeenCalled();
    expect(requests).toEqual([]);
  });

  it("allows detailed precheck after plan approval without reintroducing the plan short-circuit", async () => {
    const classifyDetailed = vi.fn(async () => ({
      decision: "allow" as const,
      reason: "The approved plan includes this reversible write.",
    }));
    const { decider, requests } = recordingDecider("deny");
    const engine = new PermissionEngine({
      mode: "plan",
      decider,
      classifier: { classify: async () => undefined, classifyDetailed },
    });
    engine.approvePlan();

    const resolution = await engine.resolve(writeRequest(), write);

    expect(classifyDetailed).toHaveBeenCalledTimes(1);
    expect(resolution).toMatchObject({ decision: "allow", via: "classifier" });
    expect(requests).toEqual([]);
  });
});
