import { isModelParameters, type ModelParameters, type ModelRequestOptions, type ProviderModel } from "@innocenceharness/harness-providers";
import type { ProviderProtocol } from "./model-factory";
import { compatibleEffort } from "./request-options";

type Payload = Record<string, unknown>;

const normalized = (key: string) => key.toLowerCase().replace(/[-_.\s]/g, "");
const generationKeys = new Map([
  "temperature", "seed", "topP", "topK", "frequencyPenalty", "presencePenalty", "stopSequences",
  "logprobs", "responseLogprobs", "audioTimestamp", "mediaResolution",
].map((key) => [normalized(key), key]));

function invalid(): never {
  throw new Error("Invalid or conflicting model request parameters");
}

function object(value: unknown): Payload {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Payload;
}

/** 独占字段经共享校验拒绝。其余参数也只能补充，不得替换运行时已有的内容。 */
function mergeParameters(body: Payload, custom: ModelParameters, generation?: Payload): void {
  if (!isModelParameters(custom)) invalid();
  const rootKeys = new Set(Object.keys(body).map(normalized));
  const configKeys = new Set(Object.keys(generation ?? {}).map(normalized));
  function addToConfig(key: string, value: unknown) {
    const name = normalized(key);
    if (!generation || configKeys.has(name)) invalid();
    configKeys.add(name);
    generation[generationKeys.get(name) ?? key] = value;
  }
  let nested = false;
  for (const [key, value] of Object.entries(custom)) {
    const name = normalized(key);
    if (generation && name === "generationconfig") {
      if (nested) invalid();
      nested = true;
      for (const [child, item] of Object.entries(object(value))) addToConfig(child, item);
    } else if (generation && generationKeys.has(name)) {
      addToConfig(key, value);
    } else {
      if (rootKeys.has(name)) invalid();
      rootKeys.add(name);
      body[key] = value;
    }
  }
}

/** 上下文管理和协议自身都可能收紧本轮上限，不能用创建模型时的值调高它。 */
function capOutput(body: Payload, field: string, limit?: number): void {
  const current = body[field];
  if (current !== undefined && (typeof current !== "number" || !Number.isSafeInteger(current) || current < 1)) invalid();
  if (limit !== undefined && (current === undefined || current > limit)) body[field] = limit;
}

function checkBudget(budget: unknown, total: unknown): void {
  if (typeof budget === "number" && typeof total === "number" && budget >= total) invalid();
}

function prepareBody(
  body: Payload,
  protocol: ProviderProtocol,
  limit: number | undefined,
  effort: string | undefined,
  serial: boolean,
  custom: ModelParameters | undefined,
): void {
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  let generation: Payload | undefined;
  if (protocol === "google") {
    generation = object(body.generationConfig ??= {});
    capOutput(generation, "maxOutputTokens", limit);
    if (generation.thinkingConfig) checkBudget(object(generation.thinkingConfig).thinkingBudget, generation.maxOutputTokens);
  } else if (protocol === "anthropic") {
    capOutput(body, "max_tokens", limit);
    if (body.thinking) checkBudget(object(body.thinking).budget_tokens, body.max_tokens);
    if (serial && hasTools) {
      const choice = object(body.tool_choice ??= { type: "auto" });
      if (choice.type !== "none") choice.disable_parallel_tool_use = true;
    }
  } else {
    if (serial && hasTools) body.parallel_tool_calls = false;
    // 部分接口会按模型标识过滤思考级别。自定义标识也要保留服务指定的映射。
    if (protocol === "responses") {
      capOutput(body, "max_output_tokens", limit);
      if (effort) object(body.reasoning ??= {}).effort = effort;
    } else {
      capOutput(body, body.max_completion_tokens === undefined ? "max_tokens" : "max_completion_tokens", limit);
      if (effort) body.reasoning_effort = effort;
    }
  }
  if (custom) mergeParameters(body, custom, generation);
}

/** 请求体只在当前模型的最终发送边界补齐。保留注入传输、代理、请求头和取消信号。 */
export function modelRequestFetch(
  transport: typeof fetch | undefined,
  protocol: ProviderProtocol,
  options: ModelRequestOptions | undefined,
  capabilities: ProviderModel["capabilities"],
): typeof fetch | undefined {
  const custom = options?.customParameters && structuredClone(options.customParameters);
  const limit = options?.maxTokens;
  const effort = options && capabilities?.reasoning !== false ? compatibleEffort(options) : undefined;
  const serial = capabilities?.parallelTools === false;
  if (!custom && !limit && !effort && !serial && !options?.reasoningTokenBudget) return transport;
  const send = transport ?? globalThis.fetch;
  const field = protocol === "google" ? "contents" : protocol === "responses" ? "input" : "messages";
  return async (input, init) => {
    if (init?.method?.toUpperCase() !== "POST" || typeof init.body !== "string") return send(input, init);
    let body: string;
    try {
      const payload = object(JSON.parse(init.body));
      if (!Object.hasOwn(payload, field)) return send(input, init);
      prepareBody(payload, protocol, limit, effort, serial, custom);
      body = JSON.stringify(payload);
    } catch {
      // 不回显解析失败的片段或用户参数值。
      invalid();
    }
    return send(input, { ...init, body });
  };
}
