import { describe, expect, it } from "vitest";
import type {
  PermissionPrecheck,
  PermissionResolution,
} from "@innocenceharness/harness-permissions";
import type { HarnessEvent } from "@innocenceharness/harness-session";
import type { RuntimeHooks } from "../src/runtime-types";
import { forwardHarnessEvent, toRuntimePermissionEvent } from "../src/runtime-events";

const META = { readOnly: false, sideEffect: "paths" as const };

const precheck: PermissionPrecheck = {
  decision: "ask",
  fallback: "undecided",
  reason: "scope needs a human decision",
};

function captureHooks(): RuntimeHooks & { receipts: unknown[] } {
  const receipts: unknown[] = [];
  return {
    receipts,
    onDelta: () => {},
    onTool: () => {},
    onThinking: () => {},
    onCompleted: () => {},
    onError: () => {},
    askPermission: async () => "deny",
    onPermission: (_sessionId, _messageId, event) => receipts.push(event),
    log: () => {},
  };
}

describe("permission precheck receipts", () => {
  it.each(["allow", "deny"] as const)(
    "forwards a %s precheck with its cached source and original reason",
    (decision) => {
      const hooks = captureHooks();
      const cachedPrecheck: PermissionPrecheck = {
        decision,
        reason: "original verdict reason",
        cached: true,
      };
      const event: HarnessEvent = {
        type: "permission",
        id: "call-cached",
        toolName: "Write",
        resolution: {
          decision,
          via: "classifier",
          reason: "current pipeline reason",
          precheck: cachedPrecheck,
        } satisfies PermissionResolution,
      };

      forwardHarnessEvent(hooks, "session-1", "message-1", event);

      expect(hooks.receipts).toEqual([{
        type: "permission",
        id: "call-cached",
        toolName: "Write",
        resolution: { via: "classifier", decision, precheck: cachedPrecheck },
      }]);
    },
  );

  it("forwards a fallback precheck separately from the human decision", () => {
    const hooks = captureHooks();
    forwardHarnessEvent(hooks, "session-1", "message-1", {
      type: "permission",
      id: "call-fallback",
      toolName: "Write",
      resolution: {
        decision: "deny",
        via: "ask",
        reason: "用户拒绝\n\nprivate denial note",
        precheck: { decision: "ask", fallback: "error" },
      } satisfies PermissionResolution,
    });

    expect(hooks.receipts).toEqual([{
      type: "permission",
      id: "call-fallback",
      toolName: "Write",
      resolution: {
        via: "ask",
        decision: "deny",
        precheck: { decision: "ask", fallback: "error" },
      },
    }]);
    expect(JSON.stringify(hooks.receipts)).not.toContain("private denial note");
  });

  it("does not infer a precheck for legacy resolutions", () => {
    const event: HarnessEvent = {
      type: "permission",
      id: "legacy-call",
      toolName: "Read",
      resolution: { decision: "allow", via: "ask", reason: "legacy" },
    };

    expect(toRuntimePermissionEvent(event)).toEqual({
      type: "permission",
      id: "legacy-call",
      toolName: "Read",
      resolution: { via: "ask", decision: "allow" },
    });
    expect(toRuntimePermissionEvent(event).resolution).not.toHaveProperty("precheck");
  });

  it("does not add precheck data to the persisted request when a classifier decides", async () => {
    const { PermissionEngine } = await import("@innocenceharness/harness-permissions");
    const request = {
      toolName: "Write",
      resource: { action: "write", kind: "path", scope: "guide.md" },
      args: { path: "guide.md" },
      toolCallId: "call-1",
    };
    const engine = new PermissionEngine({
      mode: "ask",
      decider: { ask: async () => "deny" },
      classifier: {
        classify: async () => undefined,
        classifyDetailed: async () => precheck,
      },
    });

    const result = await engine.resolveWithDenialNote(request, META);
    expect(result.resolution).toMatchObject({
      decision: "deny",
      via: "ask",
      precheck,
    });
    expect(request).not.toHaveProperty("precheck");
  });
});
