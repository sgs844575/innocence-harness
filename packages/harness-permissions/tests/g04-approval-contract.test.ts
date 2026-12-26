import { describe, expect, expectTypeOf, it } from "vitest";
import {
  PermissionEngine,
  createPermissionsService,
  resourceGrantKey,
  type AskDecision,
  type AskResponse,
  type PermissionAuditEntry,
  type PermissionClassificationInput,
  type PermissionDecider,
  type PermissionOrigin,
  type PermissionRequest,
  type PermissionResolution,
  type PolicyRule,
} from "@innocenceharness/harness-permissions";

const write = { readOnly: false, sideEffect: "paths" as const };
const read = { readOnly: true, sideEffect: "none" as const };

function request(
  toolName: string,
  scope: string,
  origin?: PermissionOrigin,
): PermissionRequest {
  return {
    toolName,
    resource: { action: toolName === "Read" ? "read" : "write", kind: "path", scope },
    args: { path: scope },
    ...(origin ? { origin } : {}),
  };
}

const origins: PermissionOrigin[] = [
  { kind: "main" },
  { kind: "subagent", childId: "child-1" },
  { kind: "teammate", childId: "child-2", routeId: "route-2" },
  { kind: "background", taskId: "task-1", routeId: "route-1" },
];

describe("G-04 permission contracts", () => {
  it("exports additive origin, decision-note and resolution-source types", () => {
    expectTypeOf<PermissionOrigin>().toEqualTypeOf<{
      kind: "main" | "subagent" | "teammate" | "background";
      childId?: string;
      routeId?: string;
      taskId?: string;
    }>();
    expectTypeOf<AskDecision>().toEqualTypeOf<{ response: AskResponse; note?: string }>();
    expectTypeOf<PermissionRequest["origin"]>().toEqualTypeOf<PermissionOrigin | undefined>();
    expectTypeOf<PolicyRule["source"]>().toEqualTypeOf<"plugin" | "project" | undefined>();
    expectTypeOf<PermissionResolution["source"]>().toEqualTypeOf<
      "project" | "session" | "plugin" | undefined
    >();
    expectTypeOf<PermissionResolution["reasonCode"]>().toEqualTypeOf<string | undefined>();
    expectTypeOf<PermissionResolution["origin"]>().toEqualTypeOf<PermissionOrigin | undefined>();
    expectTypeOf<PermissionDecider["ask"]>().returns.toEqualTypeOf<
      Promise<AskResponse | AskDecision>
    >();
  });

  it.each(origins)("preserves $kind origin through ask, audit and resolution", async (origin) => {
    const asked: PermissionRequest[] = [];
    const audit: PermissionAuditEntry[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (req) => {
          asked.push(req);
          return "allow";
        },
      },
      audit: (entry) => audit.push(entry),
    });

    const resolution = await engine.resolve(request("Read", "src/a.ts", origin), read);

    expect(asked[0]?.origin).toEqual(origin);
    expect(audit[0]?.request.origin).toEqual(origin);
    expect(resolution.origin).toEqual(origin);
  });

  it("omits origin from old requests and resolutions when it was not supplied", async () => {
    const asked: PermissionRequest[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (req) => {
          asked.push(req);
          return "allow";
        },
      },
    });

    const resolution = await engine.resolve(request("Read", "src/a.ts"), read);

    expect(Object.hasOwn(asked[0]!, "origin")).toBe(false);
    expect(Object.hasOwn(resolution, "origin")).toBe(false);
  });

  it.each([
    ["allow", "allowRule"],
    ["deny", "denyRule"],
  ] as const)("marks an explicit project %s rule with its source and reason code", async (vote, via) => {
    const engine = new PermissionEngine({
      mode: "ask",
      decider: { ask: async () => "allow" },
    });
    engine.addRules([
      { name: `project:${vote}`, source: "project", match: () => vote } satisfies PolicyRule,
    ]);

    const resolution = await engine.resolve(request("Read", "src/a.ts"), read);

    expect(resolution).toMatchObject({
      decision: vote,
      via,
      source: "project",
      reasonCode: via,
    });
  });

  it("marks an explicitly plugin-sourced rule as plugin, never as project", async () => {
    const engine = new PermissionEngine({
      mode: "ask",
      decider: { ask: async () => "deny" },
    });
    engine.addRules([{ name: "plugin read", source: "plugin", match: () => "allow" }]);

    const resolution = await engine.resolve(request("Read", "src/a.ts"), read);

    expect(resolution).toMatchObject({ via: "allowRule", source: "plugin", reasonCode: "allowRule" });
  });

  it("marks a reused session grant as session-sourced", async () => {
    const engine = new PermissionEngine({
      mode: "ask",
      decider: { ask: async (): Promise<AskResponse | AskDecision> => ({ response: "allowSession" }) },
    });
    const req = request("Write", "src/a.ts");

    const first = await engine.resolve(req, write);
    const second = await engine.resolve(req, write);

    expect(first).toMatchObject({ decision: "allow", via: "ask" });
    expect(second).toMatchObject({
      decision: "allow",
      via: "sessionGrant",
      source: "session",
      reasonCode: "sessionGrant",
    });
  });

  it("keeps plugin rules when the host swaps the dynamic project-rule wrapper", async () => {
    let projectAllowsRead = true;
    const projectWrapper: PolicyRule = {
      name: "project rules",
      source: "project",
      match: (call) => {
        if (call.toolName !== "Read") return "skip";
        return projectAllowsRead ? "allow" : "skip";
      },
    };
    const pluginRule: PolicyRule = {
      name: "plugin denies edits",
      match: (call) => (call.toolName === "Write" ? "deny" : "skip"),
    };
    const service = createPermissionsService({
      mode: "ask",
      decider: { ask: async () => "allow" },
    });
    service.registerPolicyRule(pluginRule);
    service.engine.addRules([projectWrapper]);

    const allowed = await service.engine.resolve(request("Read", "src/a.ts"), read);
    projectAllowsRead = false;
    const refreshed = await service.engine.resolve(request("Read", "src/a.ts"), read);
    const pluginDenied = await service.engine.resolve(request("Write", "src/a.ts"), write);

    expect(allowed).toMatchObject({ via: "allowRule", source: "project" });
    expect(refreshed.via).toBe("ask");
    expect(pluginDenied.via).toBe("denyRule");
    expect(pluginDenied.source).not.toBe("project");
    expect(service.policyRules()).toEqual([pluginRule]);
  });

  it("keeps legacy string and object allow answers compatible", async () => {
    for (const answer of ["allow", { response: "allow" }] as const satisfies readonly (
      | AskResponse
      | AskDecision
    )[]) {
      const engine = new PermissionEngine({
        mode: "ask",
        decider: { ask: async () => answer },
      });
      await expect(engine.resolve(request("Read", "src/a.ts"), read)).resolves.toMatchObject({
        decision: "allow",
        via: "ask",
      });
    }
  });

  it("returns a nonblank denial note only through the private detailed result", async () => {
    const note = "  不允许写入\n原因：保留首尾空格与换行  ";
    const audit: PermissionAuditEntry[] = [];
    const classifierInputs: PermissionClassificationInput[] = [];
    const engine = new PermissionEngine({
      mode: "ask",
      decider: { ask: async () => ({ response: "deny", note }) },
      audit: (entry) => audit.push(entry),
      classifier: {
        classify: async (input) => {
          classifierInputs.push(input);
          return undefined;
        },
      },
    });

    const detailed = await engine.resolveWithDenialNote(request("Write", "src/a.ts"), write);

    expect(detailed.resolution).toMatchObject({ decision: "deny", via: "ask" });
    expect(detailed.denialNote).toBe(note);
    expect(Object.hasOwn(detailed.resolution, "denialNote")).toBe(false);
    expect(JSON.stringify(detailed.resolution)).not.toContain(note);
    expect(JSON.stringify(audit)).not.toContain(note);

    await engine.resolve(request("Write", "src/b.ts"), write);
    expect(JSON.stringify(classifierInputs[0]?.recentDenials)).not.toContain(note);
  });

  it.each([undefined, "", " \n\t"])("omits a blank denial note (%j)", async (note) => {
    const engine = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async (): Promise<AskResponse | AskDecision> => ({
          response: "deny",
          ...(note === undefined ? {} : { note }),
        }),
      },
    });

    const detailed = await engine.resolveWithDenialNote(request("Write", "src/a.ts"), write);

    expect(detailed.resolution.decision).toBe("deny");
    expect(Object.hasOwn(detailed, "denialNote")).toBe(false);
  });

  it("ignores a note attached to an allow answer", async () => {
    const engine = new PermissionEngine({
      mode: "ask",
      decider: { ask: async () => ({ response: "allow", note: "not a denial" }) },
    });

    const detailed = await engine.resolveWithDenialNote(request("Read", "src/a.ts"), read);

    expect(detailed).toEqual({
      resolution: {
        decision: "allow",
        via: "ask",
        reason: "用户本次允许",
        reasonCode: "ask",
      },
    });
  });

  it("does not carry a prior user note into a later rule denial", async () => {
    let calls = 0;
    const note = "only the first answer";
    const engine = new PermissionEngine({
      mode: "ask",
      decider: {
        ask: async () => {
          calls += 1;
          return calls === 1 ? { response: "deny", note } : "allow";
        },
      },
    });

    const first = await engine.resolveWithDenialNote(request("Write", "src/a.ts"), write);
    engine.addRules([{ name: "deny later writes", match: () => "deny" }]);
    const second = await engine.resolveWithDenialNote(request("Write", "src/b.ts"), write);

    expect(first.denialNote).toBe(note);
    expect(second.resolution.via).toBe("denyRule");
    expect(Object.hasOwn(second, "denialNote")).toBe(false);
  });

  it("keeps toolCallId out of the classifier payload while preserving host correlation", async () => {
    const toolCallId = "call-correlation-1";
    let asked: PermissionRequest | undefined;
    let classified: PermissionRequest | undefined;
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
      classifier: {
        classify: async (input) => {
          classified = input.request;
          return undefined;
        },
      },
    });
    const req = { ...request("Read", "src/a.ts"), toolCallId };

    const resolution = await engine.resolveWithDenialNote(req, read);

    expect(asked?.toolCallId).toBe(toolCallId);
    expect(audit[0]?.request.toolCallId).toBe(toolCallId);
    expect(classified?.toolCallId).toBeUndefined();
    expect(Object.hasOwn(classified!, "toolCallId")).toBe(false);
    expect(Object.hasOwn(resolution, "toolCallId")).toBe(false);
  });

  it("does not let a plan session grant bypass a later plan ask", async () => {
    const asked: PermissionRequest[] = [];
    const engine = new PermissionEngine({
      mode: "plan",
      decider: {
        ask: async (req) => {
          asked.push(req);
          return { response: "allowSession" };
        },
      },
    });
    const planRequest: PermissionRequest = {
      toolName: "plan_submit",
      resource: { action: "submit", kind: "plan", scope: "session" },
      args: { plan: "plan" },
    };
    engine.grantSession(resourceGrantKey(planRequest.toolName, planRequest.resource));

    const first = await engine.resolve(planRequest, read);
    const second = await engine.resolve(planRequest, read);

    expect([first.via, second.via]).toEqual(["ask", "ask"]);
    expect(asked).toHaveLength(2);
  });
});
