import { isModelParameters, type ModelParameters } from "@innocenceharness/harness-providers";
import type { PresetModelMeta } from "./modelPresets";

const choices = {
  inputModalities: ["text", "image", "audio", "video", "document"],
  outputModalities: ["text", "image", "audio", "video", "vector"],
  capabilities: ["tools", "parallelTools", "reasoning", "streaming", "structuredOutput", "systemMessage",
    "embedding", "rerank", "computerUse"],
  nativeCapabilities: ["webSearch", "document", "image", "audio", "video", "tools", "structuredOutput", "reasoning"],
} as const;

/** 省略表示继承，空集合表示用户明确关闭全组。模型声明不授予网络和工具权限。 */
export interface ModelConfiguration {
  inputModalities?: (typeof choices.inputModalities)[number][];
  outputModalities?: (typeof choices.outputModalities)[number][];
  capabilities?: (typeof choices.capabilities)[number][];
  nativeCapabilities?: (typeof choices.nativeCapabilities)[number][];
  audio?: boolean;
  parallelTools?: boolean;
  defaultReasoningEffort?: string;
  reasoningTokenBudget?: number;
  customParameters?: ModelParameters;
}

export const MODEL_CAPABILITY_FLAGS = {
  inputModalities: { vision: "image", audio: "audio", video: "video", pdf: "document" },
  capabilities: { tools: "tools", parallelTools: "parallelTools", reasoning: "reasoning", streaming: "streaming",
    structuredOutput: "structuredOutput", systemMessage: "systemMessage" },
  nativeCapabilities: { webSearch: "webSearch" },
} as const;

const groups = Object.keys(MODEL_CAPABILITY_FLAGS) as (keyof typeof MODEL_CAPABILITY_FLAGS)[];
const choiceKeys = Object.keys(choices) as (keyof typeof choices)[];
const flags = groups.flatMap((group) => Object.keys(MODEL_CAPABILITY_FLAGS[group]));

export function syncModelCapabilities<T extends PresetModelMeta>(model: T): T {
  const next = { ...model };
  for (const group of groups) {
    const values: readonly string[] | undefined = model[group];
    if (!values) continue;
    for (const [key, value] of Object.entries(MODEL_CAPABILITY_FLAGS[group])) {
      Object.assign(next, { [key]: values.includes(value) });
    }
  }
  return next;
}

/** 新组整体覆盖，旧版的独立布尔开关只改变相应一项。重置整组时移除旧投影。 */
export function mergeModelCapabilities<T extends PresetModelMeta>(base: T, patch: Partial<PresetModelMeta>): T {
  const next = { ...base, ...patch };
  for (const group of groups) {
    const bits = Object.entries(MODEL_CAPABILITY_FLAGS[group]);
    if (Object.hasOwn(patch, group)) {
      if (patch[group] === undefined) {
        for (const [key] of bits) if (!Object.hasOwn(patch, key)) Reflect.deleteProperty(next, key);
      }
      continue;
    }
    if (!base[group]) continue;
    const set = new Set<string>(base[group]);
    for (const [key, flag] of bits) {
      const enabled = patch[key as keyof PresetModelMeta];
      if (enabled === true) set.add(flag);
      if (enabled === false) set.delete(flag);
    }
    if (group === "capabilities" && patch.tools === false && patch.parallelTools === undefined) set.delete("parallelTools");
    Object.assign(next, { [group]: [...set] });
  }
  if (!next.capabilities && patch.tools === false && next.parallelTools) next.parallelTools = false;
  return syncModelCapabilities(next);
}

function isRecord(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw);
}

export function reasoningLevel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const value = raw.trim();
  return value && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value) &&
    !["__proto__", "constructor", "prototype"].includes(value) ? value : undefined;
}

export function normalizeReasoningEfforts(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = [...new Set(raw.map(reasoningLevel).filter((value): value is string => value !== undefined))];
  return list.length || !raw.length ? list : undefined;
}

export function normalizeReasoningParamMap(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const name = reasoningLevel(key);
    const param = reasoningLevel(value);
    if (!name || !param || Object.hasOwn(out, name)) return undefined;
    out[name] = param;
  }
  return Object.keys(out).length ? out : undefined;
}

export function tokenCount(value: unknown, limit?: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && (limit === undefined || value <= limit)
    ? value : undefined;
}

function choiceList(key: keyof typeof choices, raw: unknown): string[] | undefined {
  const allowed: readonly string[] = choices[key];
  if (!Array.isArray(raw) || !raw.every((value) => allowed.includes(value))) return undefined;
  return [...new Set<string>(raw)];
}

/** 旧配置读取容错，独立丢弃无效字段。交互式写入另行严格校验。 */
export function normalizeModelConfiguration(raw: unknown): ModelConfiguration {
  const result: ModelConfiguration = {};
  if (!isRecord(raw)) return result;
  for (const key of choiceKeys) {
    const values = choiceList(key, raw[key]);
    if (values) Object.assign(result, { [key]: values });
  }
  for (const key of ["audio", "parallelTools"] as const) {
    if (typeof raw[key] === "boolean") result[key] = raw[key];
  }
  const effort = reasoningLevel(raw.defaultReasoningEffort);
  const supported = normalizeReasoningEfforts(raw.reasoningEfforts);
  if (effort && (!supported || supported.includes(effort))) result.defaultReasoningEffort = effort;
  const window = tokenCount(raw.contextWindow);
  const budget = tokenCount(raw.reasoningTokenBudget, tokenCount(raw.maxOutput, window) ?? window);
  if (budget) result.reasoningTokenBudget = budget;
  if (isModelParameters(raw.customParameters)) result.customParameters = structuredClone(raw.customParameters);
  return result;
}

export interface ModelConfigurationIssue {
  field: string;
  reason: "invalid" | "limit" | "unsupported";
}

/** 返回字段定位信息，不包含用户输入的值。 */
export function validateModelConfiguration(raw: unknown): ModelConfigurationIssue | undefined {
  const invalid = (field: string, reason: ModelConfigurationIssue["reason"] = "invalid") => ({ field, reason });
  if (!isRecord(raw) || typeof raw.id !== "string" || !raw.id.trim() || raw.id !== raw.id.trim()) return invalid("id");
  for (const field of ["name", "group"]) {
    if (raw[field] !== undefined && typeof raw[field] !== "string") return invalid(field);
  }
  for (const field of flags) {
    if (raw[field] !== undefined && typeof raw[field] !== "boolean") return invalid(field);
  }
  for (const field of choiceKeys) {
    const values = raw[field];
    if (values !== undefined && (!Array.isArray(values) || choiceList(field, values)?.length !== values.length)) return invalid(field);
  }
  const window = tokenCount(raw.contextWindow);
  if (raw.contextWindow !== undefined && !window) return invalid("contextWindow");
  for (const field of ["maxInput", "maxOutput", "reasoningTokenBudget"]) {
    const limit = field === "reasoningTokenBudget" ? tokenCount(raw.maxOutput) ?? window : window;
    if (raw[field] !== undefined && !tokenCount(raw[field], limit)) return invalid(field, "limit");
  }
  const levels = normalizeReasoningEfforts(raw.reasoningEfforts);
  if (raw.reasoningEfforts !== undefined && (!Array.isArray(raw.reasoningEfforts) || levels?.length !== raw.reasoningEfforts.length)) {
    return invalid("reasoningEfforts");
  }
  if (raw.reasoningParamMap !== undefined && !normalizeReasoningParamMap(raw.reasoningParamMap)) return invalid("reasoningParamMap");
  const defaultLevel = reasoningLevel(raw.defaultReasoningEffort);
  if (raw.selectedReasoningEffort !== undefined && raw.selectedReasoningEffort !== "" &&
      !reasoningLevel(raw.selectedReasoningEffort)) return invalid("selectedReasoningEffort");
  if (raw.defaultReasoningEffort !== undefined && (!defaultLevel || (levels && !levels.includes(defaultLevel)))) {
    return invalid("defaultReasoningEffort", "unsupported");
  }
  const model = syncModelCapabilities(raw as PresetModelMeta);
  if (model.parallelTools && !model.tools) return invalid("parallelTools", "unsupported");
  if (model.reasoning && levels && !levels.some((value) => value !== "off" && value !== "none")) {
    return invalid("reasoningEfforts", "unsupported");
  }
  if (raw.customParameters !== undefined && !isModelParameters(raw.customParameters)) return invalid("customParameters");
  return undefined;
}
