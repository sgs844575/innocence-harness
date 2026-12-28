import {
  APICallError,
  AISDKError,
  EmptyResponseBodyError,
  InvalidArgumentError,
  InvalidPromptError,
  InvalidResponseDataError,
  JSONParseError,
  LoadAPIKeyError,
  LoadSettingError,
  NoSuchModelError,
  TypeValidationError,
  UnsupportedFunctionalityError,
} from "@ai-sdk/provider";
import { NoOutputGeneratedError } from "ai";
import { ModelInputError, streamOneHarnessStep, type HarnessStepEvent, type StreamOneHarnessStepRequest } from "@innocenceharness/harness-ai-runtime";
import type { ProviderModel } from "@innocenceharness/harness-providers";
import type { ModelConnectionFailureCode, ModelConnectionResult } from "../shared/ipc";

const PROBE_TIMEOUT_MS = 10_000;
const PROBE_SYSTEM = "Connection check only. Do not use tools. Reply with OK.";
const PROBE_MESSAGE = "Reply with OK.";
const NETWORK_CODES = new Set([
  "EAI_AGAIN", "ECONNABORTED", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH",
  "ENETDOWN", "ENETUNREACH", "ENOTFOUND", "EPIPE", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_SOCKET",
]);

type ErrorShape = {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  response?: { status?: unknown };
  cause?: unknown;
  errors?: unknown;
  lastError?: unknown;
};

function errorChain(error: unknown): ErrorShape[] {
  const chain: ErrorShape[] = [];
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  while (pending.length > 0 && chain.length < 32) {
    const current = pending.shift();
    if (current === null || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const shape = current as ErrorShape;
    chain.push(shape);
    if (shape.cause !== undefined) pending.push(shape.cause);
    if (Array.isArray(shape.errors)) pending.push(...shape.errors);
    if (shape.lastError !== undefined) pending.push(shape.lastError);
    if (typeof shape.response === "object" && shape.response !== null) pending.push(shape.response);
  }
  return chain;
}

function statusOf(shape: ErrorShape): number | undefined {
  for (const value of [shape.statusCode, shape.status, shape.response?.status]) {
    if (typeof value === "number" && Number.isInteger(value)) return value;
  }
  return undefined;
}

function isStructuredError(shape: ErrorShape): boolean {
  return APICallError.isInstance(shape) || AISDKError.isInstance(shape) || NoOutputGeneratedError.isInstance(shape);
}

function statusFailure(status: number | undefined): ModelConnectionFailureCode | undefined {
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "modelNotFound";
  if (status === 408 || (typeof status === "number" && status >= 500)) return "unreachable";
  if (status !== undefined && status >= 400 && status < 500) return "format";
  return undefined;
}

/** 将异常投影为安全类别；结构化错误优先，绝不返回消息、地址或响应正文。 */
export function classifyModelConnectionError(
  error: unknown,
  deadlineSignal?: AbortSignal,
): ModelConnectionFailureCode {
  if (deadlineSignal?.aborted) return "timeout";
  const chain = errorChain(error);
  if (chain.some((shape) => AISDKError.isInstance(shape) && shape.name === "AbortError")) return "timeout";
  const structured = chain.some(isStructuredError);
  const status = chain.map(statusOf).find((value) => value !== undefined);
  const structuredStatus = statusFailure(status);
  if (structuredStatus) return structuredStatus;
  if (chain.some((shape) => LoadAPIKeyError.isInstance(shape))) return "auth";
  if (chain.some((shape) => NoSuchModelError.isInstance(shape))) return "modelNotFound";
  if (chain.some((shape) => JSONParseError.isInstance(shape) || TypeValidationError.isInstance(shape)
    || InvalidResponseDataError.isInstance(shape) || EmptyResponseBodyError.isInstance(shape)
    || NoOutputGeneratedError.isInstance(shape))) return "format";
  if (chain.some((shape) => shape instanceof ModelInputError || UnsupportedFunctionalityError.isInstance(shape))) return "unsupported";
  if (chain.some((shape) => shape.code === "ERR_INVALID_URL" || shape.code === "ERR_INVALID_ARG_TYPE")) return "noUrl";
  if (chain.some((shape) => typeof shape.code === "string" && NETWORK_CODES.has(shape.code))) return "unreachable";
  if (chain.some((shape) => InvalidArgumentError.isInstance(shape) || InvalidPromptError.isInstance(shape) || LoadSettingError.isInstance(shape))) {
    return "format";
  }
  // 仅有无结构化信息的普通异常才使用保守文本兜底（模型列表拉取等边界）。
  if (structured) return "unknown";
  const messages = chain.flatMap((shape) => typeof shape.message === "string" ? [shape.message] : []);
  const statusMatch = messages.map((message) => /\bHTTP\s+(400|401|403|404|408|429|5\d{2})\b/i.exec(message)).find((match) => match !== null);
  if (statusMatch) return statusFailure(Number(statusMatch[1])) ?? "unknown";
  if (messages.some((message) => /\b(?:unauthorized|forbidden|authentication|invalid api key|invalid credential)\b/i.test(message))) return "auth";
  if (messages.some((message) => /\b(?:model not found|no such model|unknown model|model does not exist)\b/i.test(message))) return "modelNotFound";
  if (messages.some((message) => /\b(?:fetch failed|failed to fetch|network|econnrefused|econnreset|enotfound|etimedout|socket hang up)\b/i.test(message))) return "unreachable";
  if (messages.some((message) => /no (?:output|content|object) generated|invalid (?:json|response)|could not parse|failed to parse|schema|validation/i.test(message))) return "format";
  return "unknown";
}

function invalidResult(code: ModelConnectionFailureCode): ModelConnectionResult {
  return { ok: false, code };
}

function isNetworkModel(model: ProviderModel): boolean {
  if (model.providerId === "mock" || model.modelId === "mock") return false;
  return typeof model.value === "object" && model.value !== null
    && (typeof (model.value as { doStream?: unknown }).doStream === "function"
      || typeof (model.value as { doGenerate?: unknown }).doGenerate === "function");
}

function sanitizeCarrier(model: ProviderModel): ProviderModel {
  return {
    providerId: model.providerId,
    modelId: model.modelId,
    value: model.value,
    ...(model.apiFormat && { apiFormat: model.apiFormat }),
    ...(model.requestOptions && { requestOptions: model.requestOptions }),
    capabilities: { ...model.capabilities, tools: false, parallelTools: false },
  };
}

/** 执行一次无工具、无历史的最小调用；到时中止并关闭迭代器，不重试。 */
export function createModelConnectionProbe(
  stream: (request: StreamOneHarnessStepRequest) => AsyncIterable<HarnessStepEvent> = streamOneHarnessStep,
) {
  return async (model: ProviderModel): Promise<ModelConnectionResult> => {
    if (!model || !isNetworkModel(model)) return invalidResult("unsupported");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new DOMException("Connection probe timed out", "TimeoutError")), PROBE_TIMEOUT_MS);
    const started = performance.now();
    let sawText = false;
    let sawFinish = false;
    let failure: ModelConnectionFailureCode | undefined;
    let structuredError: unknown;
    let hasStructuredError = false;
    try {
      const events = stream({
        model: sanitizeCarrier(model),
        system: PROBE_SYSTEM,
        messages: [{ role: "user", parts: [{ type: "text", text: PROBE_MESSAGE }] }],
        tools: [],
        signal: controller.signal,
        maxRetries: 0,
        onError: (error) => {
          if (!hasStructuredError) structuredError = error;
          hasStructuredError = true;
        },
      });
      for await (const event of events) {
        if (event.type === "text" && event.text.trim()) sawText = true;
        if (event.type === "error") {
          if (!hasStructuredError) failure = classifyModelConnectionError(event.error, controller.signal);
          break;
        }
        if (event.type === "abort") {
          failure = "timeout";
          break;
        }
        if (event.type === "finish") {
          sawFinish = true;
          const metadata = event.metadata;
          if (metadata.providerId !== model.providerId || metadata.modelId !== model.modelId) {
            failure = "format";
          } else if (!sawText) {
            failure = "format";
          } else if (metadata.finishReason !== "stop") {
            failure = "format";
          }
          break;
        }
      }
      if (controller.signal.aborted) return invalidResult("timeout");
      if (hasStructuredError) return invalidResult(failure ?? classifyModelConnectionError(structuredError, controller.signal));
      if (failure) return invalidResult(failure);
      if (!sawFinish || !sawText) return invalidResult("format");
      return { ok: true, modelId: model.modelId, latencyMs: Math.max(0, Math.round(performance.now() - started)) };
    } catch (error) {
      if (controller.signal.aborted) return invalidResult("timeout");
      if (hasStructuredError) return invalidResult(failure ?? classifyModelConnectionError(structuredError, controller.signal));
      const code = failure ?? classifyModelConnectionError(error, controller.signal);
      return invalidResult(code === "unsupported" ? "format" : code);
    } finally {
      clearTimeout(timer);
    }
  };
}

export const probeModelConnection = createModelConnectionProbe();
