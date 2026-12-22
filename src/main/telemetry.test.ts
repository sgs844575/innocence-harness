import {
  InMemorySpanExporter,
  NodeTracerProvider,
  SimpleSpanProcessor,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostTelemetry } from "./telemetry";
import type { NodeTraceAdapter } from "./nodeTraceAdapter";

interface HostTelemetryTestOptions {
  enabled: () => boolean;
  createProcessors?: () => SpanProcessor[];
}

/** 直接调用 options 签名。 */
function createHost(options: HostTelemetryTestOptions): NodeTraceAdapter {
  return createHostTelemetry(options);
}

function completeRoute(telemetry: NodeTraceAdapter): void {
  telemetry.startSessionRoute({ sessionId: "session_opaque", routeId: "main" }).complete({
    finishReason: "stop",
    aborted: false,
  });
}

afterEach(() => vi.restoreAllMocks());

describe("host telemetry composition", () => {
  it("wires an active exporter into production tracing and releases it on shutdown", async () => {
    const exporter = new InMemorySpanExporter();
    const shutdown = vi.spyOn(exporter, "shutdown");
    const createProcessors = vi.fn(() => [new SimpleSpanProcessor(exporter)]);
    const telemetry = createHost({ enabled: () => true, createProcessors });

    completeRoute(telemetry);

    expect(exporter.getFinishedSpans()).toHaveLength(1);
    expect(exporter.getFinishedSpans()[0]).toMatchObject({
      name: "harness.session.route",
      attributes: {
        "harness.session.id": "session_opaque",
        "harness.route.id": "main",
        "harness.finish.reason": "stop",
      },
    });
    expect(createProcessors).toHaveBeenCalledTimes(1);

    await telemetry.dispose();

    expect(shutdown).toHaveBeenCalledTimes(1);
  });

  it("returns callable empty handles without creating or registering an exporter when disabled", async () => {
    const exporter = new InMemorySpanExporter();
    const createProcessors = vi.fn(() => [new SimpleSpanProcessor(exporter)]);
    const register = vi.spyOn(NodeTracerProvider.prototype, "register");
    const telemetry = createHost({ enabled: () => false, createProcessors });

    expect(() => {
      telemetry.startModelStep({ providerId: "provider-safe", modelId: "model-safe" }).complete({
        providerId: "provider-safe",
        modelId: "model-safe",
        finishReason: "stop",
        aborted: false,
      });
      telemetry.startToolInvocation({ sessionId: "session_opaque", toolName: "Read" }).complete("stop");
      telemetry.startMcpCall({ sessionId: "session_opaque", toolName: "mcp__server__lookup" }).complete("stop");
      completeRoute(telemetry);
    }).not.toThrow();

    expect({
      spans: exporter.getFinishedSpans().length,
      factoryCalls: createProcessors.mock.calls.length,
      registerCalls: register.mock.calls.length,
    }).toEqual({ spans: 0, factoryCalls: 0, registerCalls: 0 });
    await expect(telemetry.dispose()).resolves.toBeUndefined();
  });

  it("applies enable changes to the next span while creating the adapter only once", async () => {
    let enabled = false;
    const exporter = new InMemorySpanExporter();
    const createProcessors = vi.fn(() => [new SimpleSpanProcessor(exporter)]);
    const register = vi.spyOn(NodeTracerProvider.prototype, "register");
    const telemetry = createHost({ enabled: () => enabled, createProcessors });

    completeRoute(telemetry);
    expect(exporter.getFinishedSpans()).toHaveLength(0);

    enabled = true;
    completeRoute(telemetry);
    expect(exporter.getFinishedSpans()).toHaveLength(1);

    enabled = false;
    completeRoute(telemetry);
    expect(exporter.getFinishedSpans()).toHaveLength(1);

    enabled = true;
    completeRoute(telemetry);
    expect(exporter.getFinishedSpans()).toHaveLength(2);
    expect(createProcessors).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledTimes(1);
    await telemetry.dispose();
  });

  it("allows repeated dispose calls when telemetry was never enabled", async () => {
    const createProcessors = vi.fn(() => [new SimpleSpanProcessor(new InMemorySpanExporter())]);
    const telemetry = createHost({ enabled: () => false, createProcessors });

    await expect(telemetry.dispose()).resolves.toBeUndefined();
    await expect(telemetry.dispose()).resolves.toBeUndefined();
    expect(createProcessors).not.toHaveBeenCalled();
  });

  it("does not throw or emit content attributes for cyclic completion objects", async () => {
    const exporter = new InMemorySpanExporter();
    const telemetry = createHost({
      enabled: () => true,
      createProcessors: () => [new SimpleSpanProcessor(exporter)],
    });
    const cyclic: Record<string, unknown> = { label: "SENTINEL-CYCLIC" };
    cyclic.self = cyclic;
    const completion = {
      finishReason: "stop" as const,
      aborted: false,
      error: "SENTINEL-ERROR",
      response: cyclic,
    };

    expect(() => {
      telemetry.startSessionRoute({ sessionId: "session_opaque", routeId: "main" }).complete(completion);
    }).not.toThrow();

    const attributes = exporter.getFinishedSpans()[0]!.attributes;
    expect(attributes).not.toHaveProperty("harness.error");
    expect(attributes).not.toHaveProperty("harness.response");
    expect(JSON.stringify(attributes)).not.toContain("SENTINEL-CYCLIC");
    expect(JSON.stringify(attributes)).not.toContain("SENTINEL-ERROR");
    await telemetry.dispose();
  });

  it("degrades a processor factory failure to an empty handle and retries on the next span", async () => {
    const exporter = new InMemorySpanExporter();
    const createProcessors = vi.fn()
      .mockImplementationOnce(() => {
        throw new Error("processor failure");
      })
      .mockImplementation(() => [new SimpleSpanProcessor(exporter)]);
    const register = vi.spyOn(NodeTracerProvider.prototype, "register");
    let thrown: unknown;
    let telemetry: NodeTraceAdapter | undefined;
    try {
      telemetry = createHost({ enabled: () => true, createProcessors });
    } catch (error) {
      thrown = error;
    }

    expect.soft(thrown).toBeUndefined();
    if (!telemetry) return;

    expect(() => completeRoute(telemetry!)).not.toThrow();
    expect(exporter.getFinishedSpans()).toHaveLength(0);
    expect(register).not.toHaveBeenCalled();

    completeRoute(telemetry);
    expect(exporter.getFinishedSpans()).toHaveLength(1);
    expect(createProcessors).toHaveBeenCalledTimes(2);
    expect(register).toHaveBeenCalledTimes(1);
    await telemetry.dispose();
  });
});
