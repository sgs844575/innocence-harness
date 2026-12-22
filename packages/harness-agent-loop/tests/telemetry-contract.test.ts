import { describe, expect, it, vi } from "vitest";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import { Context } from "@innocenceharness/kernel";
import { PermissionEngine } from "@innocenceharness/harness-permissions";
import { ToolsPlugin, type Tool } from "@innocenceharness/harness-tools";
import { textMessage, type Message } from "@innocenceharness/harness-session";
import type { Delta, Provider, ProviderModel } from "@innocenceharness/harness-providers";
import type { TraceAdapter } from "@innocenceharness/harness-ai-runtime";
import { createRunLoop } from "../src";

type MockStreamPart = Awaited<ReturnType<MockLanguageModelV3["doStream"]>>["stream"] extends ReadableStream<infer Part>
  ? Part
  : never;

function sdkProviderForTurns(turns: MockStreamPart[][]): Provider & { model: ProviderModel } {
  let cursor = 0;
  const model = new MockLanguageModelV3({
    provider: "sdk-test",
    modelId: "sdk-model",
    async doStream() {
      const turn = turns[Math.min(cursor, turns.length - 1)] ?? [];
      cursor += 1;
      return { stream: convertArrayToReadableStream(turn) };
    },
  });
  return {
    id: "sdk-test",
    model: { value: model, providerId: "sdk-test", modelId: "sdk-model" },
    async *chat(): AsyncIterable<Delta> {
      throw new Error("legacy chat must not run");
    },
  };
}

function fakeTool(name: string): Tool {
  return {
    name,
    description: name,
    readOnly: false,
    sideEffect: "unknown",
    parameters: { type: "object" },
    permissionResource: () => ({ action: "write", kind: "test", scope: name }),
    execute: async () => ({ content: `${name}:ok` }),
  };
}

function recordingTelemetry() {
  const modelComplete = vi.fn();
  const toolComplete = vi.fn();
  const mcpComplete = vi.fn();
  const routeComplete = vi.fn();
  const startModelStep = vi.fn((_input: unknown) => ({ complete: modelComplete }));
  const startToolInvocation = vi.fn((_input: unknown) => ({ complete: toolComplete }));
  const startMcpCall = vi.fn((_input: unknown) => ({ complete: mcpComplete }));
  const startSessionRoute = vi.fn((_input: unknown) => ({ complete: routeComplete }));
  const adapter: TraceAdapter = {
    startModelStep,
    startToolInvocation,
    startMcpCall,
    startSessionRoute,
  };
  return {
    adapter,
    startModelStep,
    startToolInvocation,
    startMcpCall,
    startSessionRoute,
    modelComplete,
    toolComplete,
    mcpComplete,
  };
}

function inputKeys(call: unknown[]): string[] {
  expect(call).toHaveLength(1);
  return Object.keys(call[0] as Record<string, unknown>).sort();
}

describe("run loop telemetry contract", () => {
  it("passes only correlation metadata and tool names to the trace adapter", async () => {
    const telemetry = recordingTelemetry();
    const kernel = new Context();
    await kernel.plugin(ToolsPlugin);
    kernel.tools.register(fakeTool("Echo"));
    kernel.tools.register(fakeTool("mcp__server__lookup"));
    const history: Message[] = [];
    const usage = {
      inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1, text: 1, reasoning: 0 },
    };
    const provider = sdkProviderForTurns([
      [
        { type: "stream-start", warnings: [] },
        { type: "tool-call", toolCallId: "call-1", toolName: "Echo", input: JSON.stringify({ msg: "built-in" }) },
        { type: "tool-call", toolCallId: "call-2", toolName: "mcp__server__lookup", input: JSON.stringify({ query: "mcp" }) },
        { type: "finish", usage, finishReason: { unified: "tool-calls", raw: "tool-calls" } },
      ],
      [
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "text-1" },
        { type: "text-delta", id: "text-1", delta: "done" },
        { type: "finish", usage, finishReason: { unified: "stop", raw: "stop" } },
      ],
    ]);
    const loop = createRunLoop({
      tools: kernel.tools,
      provider,
      permission: new PermissionEngine({ mode: "auto", decider: { ask: async () => "deny" } }),
      history,
      systemPrompt: "SENTINEL-SYSTEM",
      workspaceRoot: "/tmp/ws",
      onEvent: () => {},
      telemetry: telemetry.adapter,
    });

    await loop(textMessage("user", "SENTINEL-USER-MESSAGE"), {
      scope: { sessionId: "sess-1", taskId: "task-1", routeId: "route-1" },
    });

    expect(telemetry.startModelStep).toHaveBeenCalledTimes(2);
    for (const call of telemetry.startModelStep.mock.calls) {
      expect(inputKeys(call)).toEqual(["modelId", "providerId"]);
    }
    expect(telemetry.startToolInvocation).toHaveBeenCalledTimes(1);
    expect(inputKeys(telemetry.startToolInvocation.mock.calls[0]!)).toEqual([
      "invocationId",
      "routeId",
      "sessionId",
      "taskId",
      "toolName",
    ]);
    expect(telemetry.startToolInvocation.mock.calls[0]![0]).toMatchObject({ toolName: "Echo" });
    expect(telemetry.startMcpCall).toHaveBeenCalledTimes(1);
    expect(inputKeys(telemetry.startMcpCall.mock.calls[0]!)).toEqual([
      "invocationId",
      "sessionId",
      "toolName",
    ]);
    expect(telemetry.startMcpCall.mock.calls[0]![0]).toMatchObject({ toolName: "mcp__server__lookup" });
    expect(telemetry.startSessionRoute).not.toHaveBeenCalled();
    expect(telemetry.toolComplete.mock.calls).toEqual([["stop"]]);
    expect(telemetry.mcpComplete.mock.calls).toEqual([["stop"]]);
  });
});
