// 模型清单经批准的双根动态装载，清单不可用时仍可使用本地预设。
import {
  MODEL_CAPABILITY_FLAGS, mergeModelCapabilities, normalizeModelConfiguration,
  normalizeReasoningEfforts, normalizeReasoningParamMap, presetEffortFixed, resolvePresetMeta,
  type ModelInfo, type PresetModelMeta,
} from "@innocenceharness/harness-electron";
import type { PluginBoot } from "./pluginBoot";
import type { ApiFormat } from "@innocenceharness/harness-providers";

type CatalogMeta = Omit<PresetModelMeta, "customParameters">;

/** 宿主侧匹配结果：命中的清单条目 id + 净化后的已定义字段集。 */
export interface ResolvedCatalogMatch {
  id: string;
  meta: CatalogMeta;
}

const flags = Object.values(MODEL_CAPABILITY_FLAGS).flatMap((group) => Object.keys(group));
const groups = [
  "inputModalities", "outputModalities", "capabilities", "nativeCapabilities",
  "defaultReasoningEffort", "reasoningTokenBudget",
] as const;

/** 清单可以单独收紧窗口或可用级别。合并后对继承的字段也要复核。 */
function checkLimits(meta: CatalogMeta, preset?: PresetModelMeta): void {
  for (const key of ["maxInput", "maxOutput", "reasoningTokenBudget"] as const) {
    const cap = key === "reasoningTokenBudget" ? meta.maxOutput ?? meta.contextWindow : meta.contextWindow;
    const value = meta[key];
    if (cap === undefined || value === undefined || value <= cap) continue;
    const fallback = preset?.[key];
    if (fallback !== undefined && fallback <= cap) meta[key] = fallback;
    else delete meta[key];
  }
  if (meta.defaultReasoningEffort && meta.reasoningEfforts && !meta.reasoningEfforts.includes(meta.defaultReasoningEffort)) {
    const fallback = preset?.defaultReasoningEffort;
    if (fallback && meta.reasoningEfforts.includes(fallback)) meta.defaultReasoningEffort = fallback;
    else delete meta.defaultReasoningEffort;
  }
}

/** 只访问白名单中的自有字段，拒绝插件注入价格、凭据、请求参数及模型身份。 */
export function sanitizeCatalogMeta(raw: unknown): CatalogMeta {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const src = raw as Record<string, unknown>;
  const own = (key: string) => Object.hasOwn(src, key) ? src[key] : undefined;
  const out: CatalogMeta = {};
  for (const key of ["name", "group"] as const) {
    const value = own(key);
    if (typeof value === "string" && value.trim()) out[key] = value.trim();
  }
  for (const key of ["contextWindow", "maxInput", "maxOutput"] as const) {
    const value = own(key);
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) out[key] = value;
  }
  for (const key of flags) {
    const value = own(key);
    if (typeof value === "boolean") Object.assign(out, { [key]: value });
  }
  const levels = normalizeReasoningEfforts(own("reasoningEfforts"));
  if (levels !== undefined) out.reasoningEfforts = levels;
  const mapping = normalizeReasoningParamMap(own("reasoningParamMap"));
  if (mapping !== undefined) out.reasoningParamMap = mapping;
  const config = normalizeModelConfiguration(Object.fromEntries(groups.map((key) => [key, own(key)])));
  for (const key of groups) {
    if (config[key] !== undefined) Object.assign(out, { [key]: config[key] });
  }
  checkLimits(out);
  return out;
}

/** 解析个别条目失败不能阻断其余模型的拉取或添加。 */
export async function matchModelCatalog(
  boot: Pick<PluginBoot, "importPlugin">,
  modelId: string,
): Promise<ResolvedCatalogMatch | undefined> {
  try {
    const carrier = (await boot.importPlugin("model-catalog")) as { matchModel?: (id: string) => unknown };
    if (typeof carrier?.matchModel !== "function") return undefined;
    const hit = await carrier.matchModel(modelId) as { id?: unknown; meta?: unknown } | undefined;
    if (!hit || typeof hit.id !== "string" || !hit.id.trim()) return undefined;
    return { id: hit.id.trim(), meta: sanitizeCatalogMeta(hit.meta) };
  } catch {
    return undefined;
  }
}

/** 已定义字段覆盖预设。旧清单的单项开关只更新继承组中的对应能力。 */
export function mergeModelMeta(
  preset: PresetModelMeta | undefined,
  catalog: Partial<PresetModelMeta> | undefined,
  modelId: string,
): ModelInfo | { id: string; source: "fetch" } {
  const merged = mergeModelCapabilities<PresetModelMeta>(preset ?? {}, sanitizeCatalogMeta(catalog));
  checkLimits(merged, preset);
  if (Object.keys(merged).length === 0) return { id: modelId, source: "fetch" };
  return { id: modelId, source: "preset", ...merged };
}

/** 接口明确禁用档位选择时，家族匹配只能补充其他能力。 */
export function resolveCatalogModel(
  providerName: string, id: string, apiFormat?: ApiFormat, catalog?: ResolvedCatalogMatch,
): ModelInfo {
  const preset = resolvePresetMeta(providerName, id, apiFormat);
  const model: ModelInfo = mergeModelMeta(preset, catalog?.meta, id);
  if (presetEffortFixed(providerName, id, apiFormat)) {
    delete model.reasoningEfforts;
    delete model.reasoningParamMap;
    delete model.defaultReasoningEffort;
    delete model.reasoningTokenBudget;
    if (preset?.reasoning === false) return mergeModelCapabilities(model, { reasoning: false });
  }
  return model;
}
