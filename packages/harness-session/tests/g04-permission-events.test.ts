import { describe, expect, it } from "vitest";
import { Context } from "@innocenceharness/kernel";
import {
  createSessionPlugin,
  type HarnessEvent,
  type Provider,
} from "@innocenceharness/harness-session";
import type { PermissionOrigin } from "@innocenceharness/harness-permissions";

const provider: Provider = { id: "test", async *chat() {} };

const origins: PermissionOrigin[] = [
  { kind: "main" },
  { kind: "subagent", childId: "child-1" },
  { kind: "teammate", childId: "child-2", routeId: "route-2" },
  { kind: "background", taskId: "task-1", routeId: "route-1" },
];

describe("G-04 permission event contract", () => {
  it.each(origins)("broadcasts $kind origin without inference or rewriting", async (origin) => {
    const ctx = new Context();
    await ctx.plugin(createSessionPlugin({ provider, sessionId: "sess-1" }));
    const seen: HarnessEvent[] = [];
    ctx.on("harness/event", (event) => seen.push(event));
    const event: HarnessEvent = {
      type: "permission",
      id: "call-1",
      toolName: "Read",
      origin,
      ...(origin.kind === "subagent" ? { invocationId: "child-invocation" } : {}),
      resolution: {
        decision: "allow",
        via: "ask",
        reason: "user allowed",
        origin,
      },
    };

    ctx.session.emit(event);

    expect(seen).toEqual([event]);
    expect(seen[0]).toMatchObject({ origin });
    if (origin.kind === "subagent") expect(seen[0]).toHaveProperty("invocationId", "child-invocation");
  });

  it("broadcasts legacy permission events with neither origin field", async () => {
    const ctx = new Context();
    await ctx.plugin(createSessionPlugin({ provider, sessionId: "sess-legacy" }));
    const seen: HarnessEvent[] = [];
    ctx.on("harness/event", (event) => seen.push(event));
    const event: HarnessEvent = {
      type: "permission",
      id: "old-call",
      toolName: "Read",
      resolution: { decision: "allow", via: "ask", reason: "legacy reason" },
    };

    ctx.session.emit(event);

    expect(seen).toEqual([event]);
    expect(Object.hasOwn(seen[0]!, "origin")).toBe(false);
    expect(Object.hasOwn(seen[0]!, "invocationId")).toBe(false);
  });
});
