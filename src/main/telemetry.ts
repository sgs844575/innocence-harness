import type { SpanProcessor } from "@opentelemetry/sdk-trace-node";
import type {
  TraceAdapter,
  TraceCompletionHandle,
  TraceFinishHandle,
} from "@innocenceharness/harness-ai-runtime";
import {
  createConsoleTraceProcessors,
  createNodeTraceAdapter,
  type NodeTraceAdapter,
} from "./nodeTraceAdapter";
import { logger } from "./logger";

export interface HostTelemetryOptions {
  /** 活设置读口。false 时不创建导出器、不注册 provider、不产生 span。 */
  enabled: () => boolean;
  /** 测试缝；缺省 = 控制台导出器。 */
  createProcessors?: () => SpanProcessor[];
}

function emptyCompletionHandle(): TraceCompletionHandle {
  return { complete() {} };
}

function emptyFinishHandle(): TraceFinishHandle {
  return { complete() {} };
}

/** Builds the host-owned tracing runtime with lazy, settings-gated exporters. */
export function createHostTelemetry(options: HostTelemetryOptions): NodeTraceAdapter {
  let adapter: NodeTraceAdapter | undefined;

  const ensure = (): NodeTraceAdapter | undefined => {
    if (!options.enabled()) return undefined;
    if (adapter) return adapter;
    try {
      adapter = createNodeTraceAdapter({
        instrumentationName: "harness-runtime",
        spanProcessors: (options.createProcessors ?? createConsoleTraceProcessors)(),
      });
      // provider 一旦 register() 就无法在进程内反注册；关掉开关后只是不再产生 span。
      return adapter;
    } catch (error) {
      logger.warn(
        "telemetry adapter creation failed",
        error instanceof Error ? error.message : String(error),
      );
      return undefined;
    }
  };

  const telemetry: TraceAdapter = {
    startModelStep: (input) => ensure()?.startModelStep(input) ?? emptyCompletionHandle(),
    startToolInvocation: (input) => ensure()?.startToolInvocation(input) ?? emptyFinishHandle(),
    startMcpCall: (input) => ensure()?.startMcpCall(input) ?? emptyFinishHandle(),
    startSessionRoute: (input) => ensure()?.startSessionRoute(input) ?? emptyCompletionHandle(),
  };

  return {
    ...telemetry,
    async dispose() {
      const current = adapter;
      adapter = undefined;
      await current?.dispose();
    },
  };
}
