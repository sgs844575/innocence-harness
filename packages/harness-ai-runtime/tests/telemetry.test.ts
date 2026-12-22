import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";
import { describe, expect, it } from "vitest";
import { createTraceAdapter } from "../src";

function setupTelemetry() {
  const exporter = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  return { exporter, telemetry: createTraceAdapter(provider.getTracer("test")) };
}

function onlySpan(exporter: InMemorySpanExporter) {
  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(1);
  return spans[0]!;
}

function attributeKeys(span: { attributes: Record<string, unknown> }): string[] {
  return Object.keys(span.attributes).sort();
}

function expectNoSentinels(
  spans: Array<{ name: string; attributes: Record<string, unknown> }>,
  sentinels: string[],
): void {
  const serialized = JSON.stringify(spans.map((span) => ({ name: span.name, attributes: span.attributes })));
  for (const sentinel of sentinels) expect(serialized).not.toContain(sentinel);
}

describe("observability adapter", () => {
  it("records only the approved model-step metadata keys", () => {
    const { exporter, telemetry } = setupTelemetry();
    const input = {
      providerId: "provider-safe",
      modelId: "model-safe",
      system: "SENTINEL-SYSTEM",
      messages: [{ role: "user", content: "SENTINEL-MESSAGES" }],
      tools: [{ name: "SENTINEL-TOOL-SCHEMA" }],
    };
    const completion = {
      providerId: "provider-safe",
      modelId: "model-safe",
      usage: {
        inputTokens: 3,
        outputTokens: 5,
        totalTokens: 8,
        reasoningTokens: 2,
        cachedInputTokens: 1,
      },
      finishReason: "stop" as const,
      aborted: false,
      responseId: "resp_opaque",
      error: "SENTINEL-ERROR",
      response: "SENTINEL-RESPONSE",
    };

    const model = telemetry.startModelStep(input);
    model.complete(completion);

    const span = onlySpan(exporter);
    expect(span.name).toBe("harness.model.step");
    expect(attributeKeys(span)).toEqual([
      "harness.finish.reason",
      "harness.model.id",
      "harness.provider.id",
      "harness.response.id",
      "harness.usage.cached_input_tokens",
      "harness.usage.input_tokens",
      "harness.usage.output_tokens",
      "harness.usage.reasoning_tokens",
      "harness.usage.total_tokens",
    ]);
    expectNoSentinels([span], ["SENTINEL-SYSTEM", "SENTINEL-MESSAGES", "SENTINEL-TOOL-SCHEMA", "SENTINEL-ERROR", "SENTINEL-RESPONSE"]);
  });

  it("records only the approved tool metadata keys and ignores arguments, resource and result", () => {
    const { exporter, telemetry } = setupTelemetry();
    const input = {
      sessionId: "sess_opaque",
      taskId: "task_opaque",
      routeId: "route_opaque",
      invocationId: "invoke_opaque",
      toolName: "Read",
      args: { path: "SENTINEL-TOOL-ARGS" },
      resource: { scope: "SENTINEL-TOOL-RESOURCE" },
    };

    const tool = telemetry.startToolInvocation(input);
    const complete: (reason: "stop", result?: unknown) => void = tool.complete;
    complete("stop", { content: "SENTINEL-TOOL-RESULT", isError: false });

    const span = onlySpan(exporter);
    expect(span.name).toBe("harness.tool.invocation");
    expect(attributeKeys(span)).toEqual([
      "harness.finish.reason",
      "harness.invocation.id",
      "harness.route.id",
      "harness.session.id",
      "harness.task.id",
      "harness.tool.name",
    ]);
    expectNoSentinels([span], ["SENTINEL-TOOL-ARGS", "SENTINEL-TOOL-RESOURCE", "SENTINEL-TOOL-RESULT"]);
  });

  it("records only the approved MCP metadata keys and ignores arguments, resource and result", () => {
    const { exporter, telemetry } = setupTelemetry();
    const input = {
      sessionId: "sess_opaque",
      invocationId: "invoke_opaque",
      toolName: "mcp__server__lookup",
      args: { query: "SENTINEL-MCP-ARGS" },
      resource: { scope: "SENTINEL-MCP-RESOURCE" },
    };

    const mcp = telemetry.startMcpCall(input);
    const complete: (reason: "stop", result?: unknown) => void = mcp.complete;
    complete("stop", { content: "SENTINEL-MCP-RESULT", isError: false });

    const span = onlySpan(exporter);
    expect(span.name).toBe("harness.mcp.call");
    expect(attributeKeys(span)).toEqual([
      "harness.finish.reason",
      "harness.invocation.id",
      "harness.mcp.tool",
      "harness.session.id",
    ]);
    expectNoSentinels([span], ["SENTINEL-MCP-ARGS", "SENTINEL-MCP-RESOURCE", "SENTINEL-MCP-RESULT"]);
  });

  it("records only the approved route metadata keys when provider and model ids are present", () => {
    const { exporter, telemetry } = setupTelemetry();
    const input = {
      sessionId: "sess_opaque",
      taskId: "task_opaque",
      routeId: "route_opaque",
      messageId: "msg_opaque",
      message: "SENTINEL-USER-MESSAGE",
    };
    const completion = {
      providerId: "provider-safe",
      modelId: "model-safe",
      usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 },
      finishReason: "stop" as const,
      aborted: false,
      responseId: "resp_opaque",
      error: "SENTINEL-ERROR",
      response: "SENTINEL-RESPONSE",
    };

    const route = telemetry.startSessionRoute(input);
    route.complete(completion);

    const span = onlySpan(exporter);
    expect(span.name).toBe("harness.session.route");
    expect(attributeKeys(span)).toEqual([
      "harness.finish.reason",
      "harness.message.id",
      "harness.model.id",
      "harness.provider.id",
      "harness.response.id",
      "harness.route.id",
      "harness.session.id",
      "harness.task.id",
      "harness.usage.input_tokens",
      "harness.usage.output_tokens",
      "harness.usage.total_tokens",
    ]);
    expectNoSentinels([span], ["SENTINEL-USER-MESSAGE", "SENTINEL-ERROR", "SENTINEL-RESPONSE"]);
  });

  it("omits optional route provider and model ids when completion does not carry them", () => {
    const { exporter, telemetry } = setupTelemetry();
    const route = telemetry.startSessionRoute({ sessionId: "sess_opaque", routeId: "main", messageId: "msg_opaque" });
    route.complete({ finishReason: "aborted", aborted: true });

    const span = onlySpan(exporter);
    expect(attributeKeys(span)).toEqual([
      "harness.finish.reason",
      "harness.message.id",
      "harness.route.id",
      "harness.session.id",
    ]);
  });

  it("does not throw or emit content attributes for cyclic completion objects", () => {
    const { exporter, telemetry } = setupTelemetry();
    const cyclic: Record<string, unknown> = { label: "SENTINEL-CYCLIC" };
    cyclic.self = cyclic;
    const completion = {
      providerId: "provider-safe",
      modelId: "model-safe",
      finishReason: "stop" as const,
      aborted: false,
      error: "SENTINEL-ERROR",
      response: cyclic,
    };

    const model = telemetry.startModelStep({ providerId: "provider-safe", modelId: "model-safe" });
    expect(() => model.complete(completion)).not.toThrow();

    const span = onlySpan(exporter);
    expect(attributeKeys(span)).toEqual([
      "harness.finish.reason",
      "harness.model.id",
      "harness.provider.id",
    ]);
    expectNoSentinels([span], ["SENTINEL-CYCLIC", "SENTINEL-ERROR"]);
  });
});
