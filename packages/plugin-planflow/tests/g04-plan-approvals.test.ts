import { describe, expect, it } from "vitest";
import { Context } from "@innocenceharness/kernel";
import {
  createPermissionsService,
  PermissionEngine,
  type AskDecision,
  type AskResponse,
  type PermissionOrigin,
  type PermissionRequest,
  type PermissionResolution,
} from "@innocenceharness/harness-permissions";
import { ToolsPlugin } from "@innocenceharness/harness-tools";
import type { MessageProcessor } from "@innocenceharness/harness-session";
import { PlanflowPlugin, PLAN_SUBMIT_TOOL_NAME } from "../src";

const writeMeta = { readOnly: false, sideEffect: "paths" as const };
const readMeta = { readOnly: true, sideEffect: "none" as const };

function planRequest(plan: string, origin?: PermissionOrigin): PermissionRequest {
  return {
    toolName: PLAN_SUBMIT_TOOL_NAME,
    resource: { action: "submit", kind: "plan", scope: "session" },
    args: { plan },
    ...(origin ? { origin } : {}),
  };
}

function processorContext() {
  return {
    signal: new AbortController().signal,
    provider: { id: "test" },
    scope: { sessionId: "session-1" },
  } as never;
}

async function mount(engine: PermissionEngine, origin?: PermissionOrigin) {
  const service = createPermissionsService(engine);
  const ctx = new Context();
  const processors: MessageProcessor[] = [];
  await ctx.plugin(ToolsPlugin);
  ctx.provide("permissions", service);
  ctx.provide("session", {
    registerProcessor: (processor: MessageProcessor) => processors.push(processor),
  });
  await ctx.plugin(PlanflowPlugin);
  return {
    service,
    ctx,
    processors,
    async submit(plan: string) {
      const resolution = await engine.resolve(planRequest(plan, origin), readMeta);
      ctx.emit("harness/event", {
        type: "permission",
        id: `plan-${plan}`,
        toolName: PLAN_SUBMIT_TOOL_NAME,
        resolution,
        ...(origin ? { origin } : {}),
      });
      return resolution;
    },
  };
}

describe("G-04 planflow ask verdict compatibility", () => {
  it("计划已失效时，不在重新进入计划档后给出旧的执行提醒", async () => {
    const engine = new PermissionEngine({ mode: "plan", decider: { ask: async () => "allow" } });
    const mounted = await mount(engine);
    try {
      await mounted.submit("A");
      engine.setMode("ask");
      engine.setMode("plan");
      const message = { role: "user" as const, parts: [{ type: "text" as const, text: "Continue" }] };
      await mounted.processors[0]!.process(message, processorContext());
      expect(message.parts).toHaveLength(1);
      await mounted.submit("B");
      await mounted.processors[0]!.process(message, processorContext());
      expect(message.parts).toHaveLength(3);
    } finally {
      await mounted.ctx.fiber.dispose();
    }
  });

  it.each([
    ["legacy string allow", "allow", true],
    ["legacy string allowSession", "allowSession", true],
    ["legacy string deny", "deny", false],
    ["object allow", { response: "allow" }, true],
    ["object allowSession", { response: "allowSession" }, true],
    ["object deny with note", { response: "deny", note: "only this result" }, false],
  ] as const)("uses %s only as a plan verdict", async (_label, answer, approved) => {
    const engine = new PermissionEngine({
      mode: "plan",
      decider: {
        ask: async (): Promise<AskResponse | AskDecision> =>
          answer as AskResponse | AskDecision,
      },
    });
    const mounted = await mount(engine);

    const resolution = await mounted.submit("A");
    const message = { role: "user" as const, parts: [{ type: "text" as const, text: "next" }] };
    await mounted.processors[0]!.process(message, processorContext());

    expect(resolution).toMatchObject({ decision: approved ? "allow" : "deny", via: "ask" });
    expect(message.parts).toHaveLength(approved ? 3 : 2);
    expect(JSON.stringify(message)).not.toContain("only this result");
  });

  it("does not treat a project rule source as a user ask verdict", async () => {
    const engine = new PermissionEngine({
      mode: "plan",
      decider: { ask: async () => "allow" },
    });
    engine.addRules([{ name: "project plans", source: "project", match: () => "deny" }]);
    const mounted = await mount(engine);

    const resolution = await mounted.submit("A");
    const message = { role: "user" as const, parts: [{ type: "text" as const, text: "next" }] };
    await mounted.processors[0]!.process(message, processorContext());

    expect(resolution.via).toBe("denyRule");
    expect(message.parts).toEqual([{ type: "text", text: "next" }]);
  });

  it("preserves approval A after B is denied despite an existing session grant", async () => {
    const answers = ["allowSession", "deny", "deny"] as const;
    const asked: PermissionRequest[] = [];
    const engine = new PermissionEngine({
      mode: "plan",
      decider: {
        ask: async (req) => {
          asked.push(req);
          return answers[Math.min(asked.length - 1, answers.length - 1)]!;
        },
      },
    });
    const origin: PermissionOrigin = { kind: "subagent", childId: "child-1" };
    const mounted = await mount(engine, origin);
    const writeRequest: PermissionRequest = {
      toolName: "Edit",
      resource: { action: "write", kind: "path", scope: "src/a.ts" },
      args: { path: "src/a.ts" },
      origin,
    };
    engine.grantSession("Edit\u0000write\u0000path\u0000src/a.ts");

    const first = await mounted.submit("A");
    const firstMessage = { role: "user" as const, parts: [{ type: "text" as const, text: "implement A" }] };
    await mounted.processors[0]!.process(firstMessage, processorContext());
    const second = await mounted.submit("B");
    mounted.service.engine.setMode("ask");
    const secondMessage = { role: "user" as const, parts: [{ type: "text" as const, text: "implement B" }] };
    await mounted.processors[0]!.process(secondMessage, processorContext());
    const writeAfterDenial = await engine.resolve(writeRequest, writeMeta);
    const afterModeSwitch = await engine.resolve(writeRequest, writeMeta);

    expect([first.via, second.via]).toEqual(["ask", "ask"]);
    expect([first.origin, second.origin]).toEqual([origin, origin]);
    expect(firstMessage.parts).toHaveLength(3);
    expect(secondMessage.parts).toHaveLength(2);
    expect(asked.map((req) => req.toolName)).toEqual([
      PLAN_SUBMIT_TOOL_NAME,
      PLAN_SUBMIT_TOOL_NAME,
    ]);
    expect(writeAfterDenial).toMatchObject({
      decision: "allow",
      via: "sessionGrant",
      source: "session",
    });
    expect(afterModeSwitch.decision).toBe("allow");
    expect(afterModeSwitch.via).toBe("sessionGrant");
  });

  it("preserves approval A after B is denied despite a project allow rule", async () => {
    const answers = ["allowSession", "deny", "deny"] as const;
    let askCount = 0;
    const engine = new PermissionEngine({
      mode: "plan",
      decider: {
        ask: async () => {
          askCount += 1;
          return answers[Math.min(askCount - 1, answers.length - 1)]!;
        },
      },
    });
    engine.addRules([{ name: "project writes", source: "project", match: (call) => call.toolName === "Edit" ? "allow" : "skip" }]);
    const mounted = await mount(engine);

    const first = await mounted.submit("A");
    await mounted.processors[0]!.process(
      { role: "user", parts: [{ type: "text", text: "implement A" }] },
      processorContext(),
    );
    const second = await mounted.submit("B");
    const writeAfterDenial = await engine.resolve(
      { toolName: "Edit", resource: { action: "write", kind: "path", scope: "src/a.ts" }, args: {} },
      writeMeta,
    );

    expect([first.via, second.via]).toEqual(["ask", "ask"]);
    expect(askCount).toBe(2);
    expect(writeAfterDenial).toMatchObject({
      decision: "allow",
      via: "allowRule",
      source: "project",
    });
  });

  it("keeps legacy events without origin or source on their original semantics", async () => {
    const engine = new PermissionEngine({
      mode: "plan",
      decider: { ask: async () => "allowSession" },
    });
    const mounted = await mount(engine);
    const resolution: PermissionResolution = await engine.resolve(planRequest("legacy"), readMeta);

    mounted.ctx.emit("harness/event", {
      type: "permission",
      id: "legacy",
      toolName: PLAN_SUBMIT_TOOL_NAME,
      resolution,
    });
    const message = { role: "user" as const, parts: [{ type: "text" as const, text: "next" }] };
    await mounted.processors[0]!.process(message, processorContext());

    expect(Object.hasOwn(resolution, "origin")).toBe(false);
    expect(Object.hasOwn(resolution, "source")).toBe(false);
    expect(message.parts).toHaveLength(3);
  });
});
