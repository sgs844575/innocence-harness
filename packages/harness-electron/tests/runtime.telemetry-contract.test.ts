import { describe, expect, it, vi } from "vitest";
import { createMockProvider } from "@innocenceharness/provider-mock";
import type { TraceAdapter } from "@innocenceharness/harness-ai-runtime";
import {
  DEFAULT_SETTINGS,
  HarnessRuntime,
  staticSpineSuite,
  type RuntimeHooks,
  type RuntimeOptions,
} from "../src";

function recordingTelemetry() {
  const routeComplete = vi.fn();
  const startSessionRoute = vi.fn((_input: unknown) => ({ complete: routeComplete }));
  const adapter: TraceAdapter = {
    startSessionRoute,
    startModelStep: vi.fn(() => ({ complete: vi.fn() })),
    startToolInvocation: vi.fn(() => ({ complete: vi.fn() })),
    startMcpCall: vi.fn(() => ({ complete: vi.fn() })),
  };
  return { adapter, startSessionRoute, routeComplete };
}

function makeHooks(): RuntimeHooks {
  return {
    onDelta: vi.fn(),
    onTool: vi.fn(),
    onThinking: vi.fn(),
    onCompleted: vi.fn(),
    onError: vi.fn(),
    askPermission: vi.fn(async () => "allow" as const),
    log: vi.fn(),
  };
}

function makeRuntime(
  telemetry: TraceAdapter,
  agentFactory?: RuntimeOptions["agentFactory"],
): HarnessRuntime {
  return new HarnessRuntime({
    settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: "" }),
    hooks: makeHooks(),
    pluginsForSession: () => [],
    providerFactory: () => createMockProvider({ turns: [{ text: "ok" }] }),
    sessionSpine: () => staticSpineSuite(),
    telemetry,
    ...(agentFactory ? { agentFactory } : {}),
  });
}

function inputKeys(call: unknown[]): string[] {
  expect(call).toHaveLength(1);
  return Object.keys(call[0] as Record<string, unknown>).sort();
}

describe("HarnessRuntime telemetry contract", () => {
  it("starts route spans without message text and completes them without response bodies", async () => {
    const telemetry = recordingTelemetry();
    const runtime = makeRuntime(telemetry.adapter);
    try {
      await runtime.send({
        sessionId: "sess-1",
        taskId: "",
        routeId: "main",
        text: "SENTINEL-USER-MESSAGE",
        messageId: "msg-1",
      });

      expect(telemetry.startSessionRoute).toHaveBeenCalledTimes(1);
      expect(inputKeys(telemetry.startSessionRoute.mock.calls[0]!)).toEqual([
        "messageId",
        "routeId",
        "sessionId",
      ]);
      expect(telemetry.routeComplete).toHaveBeenCalledTimes(1);
      const completion = telemetry.routeComplete.mock.calls[0]![0] as Record<string, unknown>;
      expect(completion).not.toHaveProperty("response");
      expect(completion).not.toHaveProperty("error");
    } finally {
      await runtime.disposeAll();
    }
  });

  it("completes error route spans without error text or response bodies", async () => {
    const telemetry = recordingTelemetry();
    const runtime = makeRuntime(telemetry.adapter, async (_context, create) => {
      const session = await create();
      session.run = async () => {
        throw new Error("SENTINEL-RUNTIME-ERROR");
      };
      return session;
    });
    try {
      await runtime.send({
        sessionId: "sess-1",
        taskId: "task-1",
        routeId: "main",
        text: "SENTINEL-USER-MESSAGE",
        messageId: "msg-1",
      });

      expect(telemetry.startSessionRoute).toHaveBeenCalledTimes(1);
      expect(inputKeys(telemetry.startSessionRoute.mock.calls[0]!)).toEqual([
        "messageId",
        "routeId",
        "sessionId",
        "taskId",
      ]);
      expect(telemetry.routeComplete).toHaveBeenCalledTimes(1);
      const completion = telemetry.routeComplete.mock.calls[0]![0] as Record<string, unknown>;
      expect(completion).toMatchObject({ finishReason: "error", aborted: false });
      expect(completion).not.toHaveProperty("response");
      expect(completion).not.toHaveProperty("error");
    } finally {
      await runtime.disposeAll();
    }
  });
});
