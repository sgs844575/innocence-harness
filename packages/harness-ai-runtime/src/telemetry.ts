import type { Span, Tracer } from "@opentelemetry/api";
import type { FinishReason, TurnCompletion } from "@innocenceharness/harness-providers";

/** 一次模型或路由步的完成元数据；不含错误文本与模型响应。 */
export type TraceCompletionInput = Pick<
  TurnCompletion,
  "providerId" | "modelId" | "usage" | "finishReason" | "aborted" | "responseId"
>;

export interface TraceCompletionHandle {
  complete(completion: TraceCompletionInput): void;
}

export interface TraceFinishHandle {
  complete(finishReason: FinishReason): void;
}

export type TraceModelStepInput = Pick<TurnCompletion, "providerId" | "modelId">;

export interface TraceToolInput {
  sessionId?: string;
  taskId?: string;
  routeId?: string;
  invocationId?: string;
  /** 元数据：工具名。 */
  toolName?: string;
}

export interface TraceMcpInput {
  sessionId?: string;
  invocationId?: string;
  /** 元数据：MCP 工具名。 */
  toolName?: string;
}

export interface TraceRouteInput {
  sessionId?: string;
  taskId?: string;
  routeId?: string;
  messageId?: string;
}

export interface TraceAdapter {
  startModelStep(input: TraceModelStepInput): TraceCompletionHandle;
  startToolInvocation(input: TraceToolInput): TraceFinishHandle;
  startMcpCall(input: TraceMcpInput): TraceFinishHandle;
  startSessionRoute(input: TraceRouteInput): TraceCompletionHandle;
}

/** Creates a trace adapter that records only allow-listed run metadata. */
export function createTraceAdapter(tracer: Tracer): TraceAdapter {
  return {
    startModelStep(input) {
      const span = tracer.startSpan("harness.model.step");
      setOptional(span, "harness.provider.id", input.providerId);
      setOptional(span, "harness.model.id", input.modelId);
      return {
        complete(completion) {
          setCompletionAttributes(span, completion);
          span.end();
        },
      };
    },
    startToolInvocation(input) {
      const span = tracer.startSpan("harness.tool.invocation");
      setScopeAttributes(span, input);
      setOptional(span, "harness.tool.name", input.toolName);
      return finishHandle(span);
    },
    startMcpCall(input) {
      const span = tracer.startSpan("harness.mcp.call");
      setOptional(span, "harness.session.id", input.sessionId);
      setOptional(span, "harness.invocation.id", input.invocationId);
      setOptional(span, "harness.mcp.tool", input.toolName);
      return finishHandle(span);
    },
    startSessionRoute(input) {
      const span = tracer.startSpan("harness.session.route");
      setScopeAttributes(span, input);
      setOptional(span, "harness.message.id", input.messageId);
      return {
        complete(completion) {
          setCompletionAttributes(span, completion);
          span.end();
        },
      };
    },
  };
}

function finishHandle(span: Span): TraceFinishHandle {
  return {
    complete(finishReason) {
      span.setAttribute("harness.finish.reason", finishReason);
      span.end();
    },
  };
}

function setCompletionAttributes(span: Span, completion: TraceCompletionInput): void {
  setOptional(span, "harness.provider.id", completion.providerId);
  setOptional(span, "harness.model.id", completion.modelId);
  span.setAttribute("harness.finish.reason", completion.finishReason);
  setOptional(span, "harness.response.id", completion.responseId);
  setOptional(span, "harness.usage.input_tokens", completion.usage?.inputTokens);
  setOptional(span, "harness.usage.output_tokens", completion.usage?.outputTokens);
  setOptional(span, "harness.usage.total_tokens", completion.usage?.totalTokens);
  setOptional(span, "harness.usage.reasoning_tokens", completion.usage?.reasoningTokens);
  setOptional(span, "harness.usage.cached_input_tokens", completion.usage?.cachedInputTokens);
}

function setScopeAttributes(
  span: Span,
  input: { sessionId?: string; taskId?: string; routeId?: string; invocationId?: string },
): void {
  setOptional(span, "harness.session.id", input.sessionId);
  setOptional(span, "harness.task.id", input.taskId);
  setOptional(span, "harness.route.id", input.routeId);
  setOptional(span, "harness.invocation.id", input.invocationId);
}

function setOptional(span: Span, name: string, value: string | number | undefined): void {
  if (value !== undefined) span.setAttribute(name, value);
}
