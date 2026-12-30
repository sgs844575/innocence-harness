import type { CacheReport } from "@innocenceharness/harness-context-meter";
import type { RuntimeUsage } from "./metadata";
import type { ProviderProtocol } from "./model-factory";

type Fields = Record<string, unknown>;
type StreamEvidence = { reported: unknown; reason: string; rawReason?: string; uncovered: boolean };

function record(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function field(data: Fields, key: string) {
  return Object.hasOwn(data, key) ? data[key] : undefined;
}

/** 四种协议按实际位置核验，不能从标准化的 0 反推服务是否提供过这个字段。 */
function rawRead(raw: Fields, protocol: ProviderProtocol): unknown {
  if (protocol === "anthropic") return field(raw, "cache_read_input_tokens");
  if (protocol === "google") return field(raw, "cachedContentTokenCount");
  const detail = field(raw, protocol === "responses" ? "input_tokens_details" : "prompt_tokens_details");
  if (detail == null) return;
  return record(detail) ? field(detail, "cached_tokens") : NaN;
}

/** 旧计价路径仍要看到非零和异常值，不能把它们默认为未缓存的正常输入。 */
export function usageCacheRead(usage: RuntimeUsage, protocol?: ProviderProtocol) {
  const normalized = usage.inputTokenDetails.cacheReadTokens;
  if (normalized !== 0 || !protocol) return normalized;
  return record(usage.raw) && rawRead(usage.raw, protocol) === 0 ? 0 : undefined;
}

/** 消息协议单列读取、写入和其他输入。分次生成时只有各次输入的合计能与标准化总量比较。 */
function messageInput(raw: Fields, read: unknown) {
  let input = field(raw, "input_tokens");
  const iterations = field(raw, "iterations");
  const write = field(raw, "cache_creation_input_tokens") ?? 0;
  if (!count(write) || (input != null && !count(input)) || (iterations != null && !Array.isArray(iterations))) return NaN;
  if (Array.isArray(iterations) && iterations.length) {
    let sum = 0;
    for (const step of iterations) {
      const tokens = record(step) ? field(step, "input_tokens") : undefined;
      if (!count(tokens)) return NaN;
      sum += tokens;
      if (!Number.isSafeInteger(sum)) return NaN;
    }
    input = sum;
  }
  if (!count(input) || !count(read)) return;
  return input + write + read;
}

function rawInput(raw: Fields, protocol: ProviderProtocol, read: unknown) {
  switch (protocol) {
    case "anthropic": return messageInput(raw, read);
    case "google": return field(raw, "promptTokenCount");
    case "responses": return field(raw, "input_tokens");
    default: return field(raw, "prompt_tokens");
  }
}

/** 仅返回本次实际调用的可核实计量，原始协议对象不跨出适配层。 */
export function cacheReport(usage: RuntimeUsage, protocol?: ProviderProtocol, stream?: StreamEvidence): CacheReport {
  if (stream && (stream.uncovered || stream.reason === "aborted" ||
      ((stream.reason === "other" || stream.reason === "error") && !stream.rawReason?.trim()))) {
    return { status: "missing" };
  }
  const input = usage.inputTokens;
  const cached = usage.inputTokenDetails.cacheReadTokens;
  if (protocol) {
    // 消息流无原始计数时，底层也可能返回一个全零对象。以终帧明确携带的原始回报为准。
    const raw = protocol === "anthropic" && stream?.reported !== undefined ? stream.reported : usage.raw;
    if (raw == null) return { status: "missing" };
    if (!record(raw)) return { status: "invalid" };
    const read = rawRead(raw, protocol);
    const total = rawInput(raw, protocol, read);
    if ((read != null && !count(read)) || (total != null && !count(total))) return { status: "invalid" };
    if (read == null || total == null) return { status: "missing" };
    if (read !== cached || total !== input) return { status: "invalid" };
  }
  if (input == null || cached == null) return { status: "missing" };
  if (!count(input) || !count(cached) || cached > input) return { status: "invalid" };
  return { status: "reported", inputTokens: input, cachedInputTokens: cached };
}
