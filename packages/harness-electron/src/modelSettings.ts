import { resolvePresetMeta, type ModelInfo } from "./modelPresets";
import type { ApiFormat } from "@innocenceharness/harness-providers";
import {
  mergeModelCapabilities, normalizeModelConfiguration, normalizeReasoningEfforts,
  normalizeReasoningParamMap, reasoningLevel, syncModelCapabilities, tokenCount,
} from "./modelConfiguration";

const flag = (value: unknown) => typeof value === "boolean" ? value : undefined;

function withSelection(model: ModelInfo, selected: unknown): ModelInfo {
  if (selected === undefined) return model;
  const level = reasoningLevel(selected);
  return { ...model, selectedReasoningEffort: level && (!model.reasoningEfforts || model.reasoningEfforts.includes(level))
    ? level : "" };
}

/** 旧版字符串按当前预设迁移。已手改的模型保留清空状态，禁止用自动匹配覆盖。 */
export function normalizeModel(raw: unknown, providerName: string, apiFormat?: ApiFormat): ModelInfo | null {
  if (typeof raw === "string" && raw.length > 0) {
    const meta = resolvePresetMeta(providerName, raw, apiFormat);
    return meta ? { id: raw, source: "preset", ...meta } : { id: raw, source: "manual" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const src = raw as Partial<ModelInfo>;
  if (typeof src.id !== "string" || !src.id.trim()) return null;
  const contextWindow = tokenCount(src.contextWindow);
  const levels = normalizeReasoningEfforts(src.reasoningEfforts);
  const normalized: ModelInfo = {
    id: src.id,
    name: typeof src.name === "string" && src.name ? src.name : undefined,
    group: typeof src.group === "string" && src.group ? src.group : undefined,
    contextWindow,
    maxInput: tokenCount(src.maxInput, contextWindow),
    maxOutput: tokenCount(src.maxOutput, contextWindow),
    vision: flag(src.vision),
    video: flag(src.video),
    pdf: flag(src.pdf),
    tools: flag(src.tools),
    reasoning: flag(src.reasoning),
    // 旧版启用思考但没有档位时沿用默认档位。
    reasoningEfforts: src.reasoning && !src.capabilities && !levels?.length ? undefined : levels,
    reasoningParamMap: normalizeReasoningParamMap(src.reasoningParamMap),
    structuredOutput: flag(src.structuredOutput),
    webSearch: flag(src.webSearch),
    systemMessage: flag(src.systemMessage),
    streaming: flag(src.streaming),
    source: src.source === "fetch" || src.source === "manual" ? src.source : "preset",
    dirty: src.dirty === true || undefined,
    ...normalizeModelConfiguration(src),
  };
  for (const key of ["priceInput", "priceCachedInput", "priceOutput"] as const) {
    const value = src[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) normalized[key] = value;
  }
  if (normalized.source === "preset" && !normalized.dirty) {
    const preset = resolvePresetMeta(providerName, src.id, apiFormat);
    if (preset) {
      const defined = Object.fromEntries(Object.entries(normalized).filter(([, value]) => value !== undefined));
      const merged = mergeModelCapabilities({ ...preset, id: src.id, source: normalized.source }, defined);
      // 预设和显式字段可能各自合法、组合后冲突。第一次加载就按最终窗口和档位校正。
      const result: ModelInfo = { ...normalized, ...merged };
      for (const key of ["maxInput", "maxOutput", "reasoningTokenBudget"] as const) {
        const limit = key === "reasoningTokenBudget" ? result.maxOutput ?? result.contextWindow : result.contextWindow;
        result[key] = tokenCount(result[key], limit) ?? tokenCount(preset[key], limit);
      }
      if (result.defaultReasoningEffort && result.reasoningEfforts && !result.reasoningEfforts.includes(result.defaultReasoningEffort)) {
        const fallback = preset.defaultReasoningEffort;
        result.defaultReasoningEffort = fallback && result.reasoningEfforts.includes(fallback) ? fallback : undefined;
      }
      return withSelection(result, src.selectedReasoningEffort);
    }
  }
  return withSelection(syncModelCapabilities(normalized), src.selectedReasoningEffort);
}
