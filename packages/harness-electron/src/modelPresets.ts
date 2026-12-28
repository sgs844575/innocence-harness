// 模型预设按字段合并规范表、服务别名与手工校正，后者优先。
// 目录来源与再生成方式见 presets/README.md。服务之外的通用回退不应带入其他服务的专属限制。

import type { ApiFormat } from "@innocenceharness/harness-providers";
import cherryModelsJson from "./presets/models.json";
import cherryOverridesJson from "./presets/provider-models.json";
import type { ModelConfiguration } from "./modelConfiguration";
import { presetMetadata, reasoningContract, type CatalogAlias, type CatalogModel } from "./modelPresetMetadata";

export interface PresetModelMeta extends ModelConfiguration {
  name?: string;
  group?: string;
  contextWindow?: number;
  maxInput?: number;
  maxOutput?: number;
  vision?: boolean;
  /** 视频输入能力标记。 */
  video?: boolean;
  /** 文档输入能力标记。 */
  pdf?: boolean;
  tools?: boolean;
  reasoning?: boolean;
  /** 预设或用户声明的思考级别。 */
  reasoningEfforts?: string[];
  /** 思考档位 → 接口参数值映射（键为档位名）；装配 provider 时覆盖默认档位。 */
  reasoningParamMap?: Record<string, string>;
  /** 模型能力标记：结构化输出 / 原生联网搜索 / 对话中系统消息。 */
  structuredOutput?: boolean;
  webSearch?: boolean;
  systemMessage?: boolean;
  streaming?: boolean;
}

export type ModelSource = "preset" | "fetch" | "manual";

export interface ModelInfo extends PresetModelMeta {
  id: string;
  /** 输入框针对当前模型的选择，空串恢复模型默认。 */
  selectedReasoningEffort?: string;
  /** 每百万 token 的单价；0 是合法价格，缺失表示未配置。 */
  priceInput?: number;
  priceCachedInput?: number;
  priceOutput?: number;
  source: ModelSource;
  /** 用户手改保护：enrich 不覆盖已 dirty 模型的任何字段。 */
  dirty?: boolean;
}

/** 预设名称对应的服务标识及规范表归属。网关没有自有模型，使用服务别名。 */
const CHERRY_PROVIDER: Record<string, { id: string; owners: string[] }> = {
  OpenAI: { id: "openai", owners: ["openai"] },
  Anthropic: { id: "anthropic", owners: ["anthropic"] },
  DeepSeek: { id: "deepseek", owners: ["deepseek"] },
  Gemini: { id: "gemini", owners: ["google"] },
  阿里云百炼: { id: "dashscope", owners: ["alibaba"] },
  智谱开放平台: { id: "zhipu", owners: ["zhipu"] },
  Moonshot: { id: "moonshot", owners: ["moonshot"] },
  xAI: { id: "grok", owners: ["xai"] },
  Mistral: { id: "mistral", owners: ["mistral"] },
  硅基流动: { id: "silicon", owners: [] },
  OpenRouter: { id: "openrouter", owners: [] },
  "Ollama 本地": { id: "ollama", owners: [] },
};

/** 手工层只校正显式标注的上下文、输出上限及能力。 */
const MANUAL: Record<string, Record<string, PresetModelMeta>> = {
  OpenAI: {
    "gpt-5": { contextWindow: 400000, maxOutput: 128000, tools: true, reasoning: true },
    "gpt-5-mini": { contextWindow: 400000, maxOutput: 128000, tools: true, reasoning: true },
    "gpt-5-nano": { contextWindow: 400000, maxOutput: 128000, tools: true, reasoning: true },
    "gpt-4.1": { contextWindow: 1047576, maxOutput: 32768, tools: true },
    "gpt-4.1-mini": { contextWindow: 1047576, maxOutput: 32768, tools: true },
    "gpt-4.1-nano": { contextWindow: 1047576, maxOutput: 32768, tools: true },
    "gpt-4o": { contextWindow: 128000, maxOutput: 16384, vision: true, tools: true },
    "gpt-4o-mini": { contextWindow: 128000, maxOutput: 16384, vision: true, tools: true },
    o3: { contextWindow: 200000, maxOutput: 100000, tools: true, reasoning: true },
    "o4-mini": { contextWindow: 200000, maxOutput: 100000, tools: true, reasoning: true },
    o1: { contextWindow: 200000, maxOutput: 100000, reasoning: true },
  },
  Anthropic: {
    "claude-opus-4-5": { contextWindow: 200000, maxOutput: 32000, tools: true },
    "claude-sonnet-4-5": { contextWindow: 200000, maxOutput: 32000, tools: true },
    "claude-haiku-4-5": { contextWindow: 200000, maxOutput: 32000, tools: true },
    "claude-opus-4-1": { contextWindow: 200000, maxOutput: 32000, tools: true },
    "claude-sonnet-4-5-20250929": { contextWindow: 200000, maxOutput: 32000, tools: true },
  },
  DeepSeek: {
    "deepseek-chat": { contextWindow: 131072, maxOutput: 8192, tools: true },
    "deepseek-reasoner": { contextWindow: 131072, maxOutput: 8192, reasoning: true, tools: true },
  },
  Gemini: {
    "gemini-2.5-pro": { contextWindow: 1048576, maxOutput: 65536, vision: true, tools: true, reasoning: true },
    "gemini-2.5-flash": { contextWindow: 1048576, maxOutput: 65536, vision: true, tools: true, reasoning: true },
    "gemini-2.5-flash-lite": { contextWindow: 1048576, maxOutput: 65536, vision: true, tools: true },
    "gemini-2.0-flash": { contextWindow: 1048576, maxOutput: 8192, vision: true, tools: true },
  },
  阿里云百炼: {
    "qwen3-max": { contextWindow: 262144, maxOutput: 16384, tools: true, reasoning: true },
    "qwen-max": { contextWindow: 262144, maxOutput: 8192, tools: true },
    "qwen-plus": { contextWindow: 131072, maxOutput: 8192, tools: true },
    "qwen-turbo": { contextWindow: 1000000, maxOutput: 8192, tools: true },
    "qwen-long": { contextWindow: 10000000, maxOutput: 8192, tools: true },
    "qwen3-235b-a22b": { contextWindow: 131072, maxOutput: 8192, tools: true, reasoning: true },
    "qwen3-32b": { contextWindow: 131072, maxOutput: 8192, tools: true },
    "qwen-vl-max": { contextWindow: 32768, maxOutput: 2048, vision: true },
  },
  智谱开放平台: {
    "glm-4.6": { contextWindow: 200000, maxOutput: 8192, tools: true },
    "glm-4.5": { contextWindow: 200000, maxOutput: 8192, tools: true },
    "glm-4.5-air": { contextWindow: 131072, maxOutput: 4096, tools: true },
    "glm-4.5-flash": { contextWindow: 131072, maxOutput: 8192, tools: true },
    "glm-4-plus": { contextWindow: 128000, maxOutput: 4096, tools: true },
    "glm-4-flash": { contextWindow: 128000, maxOutput: 4096, tools: true },
  },
  Moonshot: {
    "kimi-k2-0905-preview": { contextWindow: 262144, maxOutput: 16384, tools: true },
    "kimi-k2-turbo-preview": { contextWindow: 262144, maxOutput: 16384, tools: true },
    "moonshot-v1-128k": { contextWindow: 131072, maxOutput: 8192, tools: true },
    "moonshot-v1-32k": { contextWindow: 32768, maxOutput: 8192, tools: true },
    "moonshot-v1-8k": { contextWindow: 8192, maxOutput: 8192, tools: true },
  },
  xAI: {
    "grok-4": { contextWindow: 256000, maxOutput: 32768, tools: true, reasoning: true },
    "grok-4-fast": { contextWindow: 256000, maxOutput: 32768, tools: true, reasoning: true },
    "grok-3": { contextWindow: 131072, maxOutput: 32768, tools: true },
    "grok-3-mini": { contextWindow: 131072, maxOutput: 32768, tools: true, reasoning: true },
    "grok-2-vision-1212": { contextWindow: 131072, maxOutput: 32768, vision: true },
  },
  Mistral: {
    "mistral-large-latest": { contextWindow: 131072, maxOutput: 8192, tools: true },
    "mistral-medium-latest": { contextWindow: 131072, maxOutput: 8192, tools: true, reasoning: true },
    "mistral-small-latest": { contextWindow: 131072, maxOutput: 8192, tools: true },
    "pixtral-large-latest": { contextWindow: 131072, maxOutput: 8192, vision: true, tools: true },
    "open-mistral-nemo": { contextWindow: 131072, maxOutput: 8192 },
  },
  硅基流动: {
    "deepseek-ai/DeepSeek-V3.2": { contextWindow: 131072, maxOutput: 8192, tools: true },
    "deepseek-ai/DeepSeek-R1": { contextWindow: 65536, maxOutput: 16384, reasoning: true, tools: true },
    "Qwen/Qwen3-235B-A22B": { contextWindow: 131072, maxOutput: 8192, tools: true, reasoning: true },
    "zai-org/GLM-4.6": { contextWindow: 200000, maxOutput: 8192, tools: true },
    "moonshotai/Kimi-K2-Instruct": { contextWindow: 262144, maxOutput: 16384, tools: true },
  },
  OpenRouter: {
    "openai/gpt-5": { contextWindow: 400000, maxOutput: 128000, tools: true, reasoning: true },
    "anthropic/claude-sonnet-4.5": { contextWindow: 200000, maxOutput: 32000, tools: true },
    "google/gemini-2.5-pro": { contextWindow: 1048576, maxOutput: 65536, vision: true, tools: true, reasoning: true },
    "x-ai/grok-4": { contextWindow: 256000, maxOutput: 32768, tools: true, reasoning: true },
  },
  "Ollama 本地": {
    "qwen3:32b": { contextWindow: 131072, tools: true },
    "qwen3:8b": { contextWindow: 32768, tools: true },
    "qwen2.5-coder:7b": { contextWindow: 32768, tools: true },
    "deepseek-r1:8b": { contextWindow: 131072, reasoning: true },
    "llama3.1:8b": { contextWindow: 131072, tools: true },
    "llama3.2:3b": { contextWindow: 131072 },
    "gemma3:12b": { contextWindow: 131072, vision: true },
    "mistral:7b": { contextWindow: 32768 },
  },
};

/** 点、下划线和大小写变体共用同一服务内的数据。 */
const norm = (id: string): string => id.replace(/[._]/g, "-").toLowerCase();
const models: CatalogModel[] = cherryModelsJson.models as CatalogModel[];
const overrides = cherryOverridesJson.overrides as CatalogAlias[];
const canonical = new Map(models.map((item) => [norm(item.id), item]));
const services = new Map<string, Map<string, CatalogAlias>>();
const generic = new Map<string, CatalogModel | undefined>(canonical);
for (const alias of overrides) {
  const service = services.get(alias.providerId) ?? new Map<string, CatalogAlias>();
  const key = norm(alias.apiModelId ?? alias.modelId);
  service.set(key, alias);
  services.set(alias.providerId, service);
  // 通用索引只存规范模型。别名缺少规范条目或多个服务指向不同条目时不猜测。
  if (canonical.has(key)) continue;
  const common = canonical.get(norm(alias.modelId));
  if (!generic.has(key)) generic.set(key, common);
  else if (generic.get(key) !== common) generic.set(key, undefined);
}

function resolveEntry(key: string, alias?: CatalogAlias, manual?: PresetModelMeta, format?: ApiFormat): PresetModelMeta {
  const base = alias ? canonical.get(norm(alias.modelId)) : generic.get(key);
  return presetMetadata(base, alias, manual, format);
}

interface ProviderEntry {
  meta: PresetModelMeta;
  alias?: CatalogAlias;
  manual?: PresetModelMeta;
}

const byProvider = new Map<string, Map<string, ProviderEntry>>();

export const PRESET_MODELS: Record<string, Record<string, PresetModelMeta>> = (() => {
  const out: Record<string, Record<string, PresetModelMeta>> = Object.create(null);
  for (const [name, { id, owners }] of Object.entries(CHERRY_PROVIDER)) {
    const aliases = services.get(id);
    const table: Record<string, PresetModelMeta> = Object.create(null);
    const ids = new Set(models.filter((item) => item.ownedBy && owners.includes(item.ownedBy)).map((item) => item.id));
    for (const item of aliases?.values() ?? []) ids.add(item.apiModelId ?? item.modelId);
    const corrections = new Map<string, PresetModelMeta>();
    for (const [key, manual] of Object.entries(MANUAL[name] ?? {})) {
      ids.add(key);
      corrections.set(norm(key), manual);
    }
    const normalized = new Map<string, ProviderEntry>();
    for (const key of ids) {
      const lookup = norm(key);
      const alias = aliases?.get(lookup);
      const manual = corrections.get(lookup);
      const meta = resolveEntry(lookup, alias, manual);
      table[key] = meta;
      normalized.set(lookup, { meta, alias, manual });
    }
    out[name] = table;
    byProvider.set(name, normalized);
    byProvider.set(id, normalized);
  }
  // 原生协议和兼容协议共用模型目录。
  out["Native generative"] = { ...out.Gemini };
  byProvider.set("Native generative", new Map(Object.entries(out["Native generative"]).map(([key, meta]) => [norm(key), { meta }])));
  return out;
})();

/** 先按服务查找，再查通用表。返回独立副本，避免设置编辑修改预设及其他配置。 */
export function resolvePresetMeta(providerName: string, modelId: string, apiFormat?: ApiFormat): PresetModelMeta | undefined {
  const key = norm(modelId);
  const entry = byProvider.get(providerName)?.get(key);
  if (entry && (!apiFormat || !entry.alias?.reasoningContracts)) return structuredClone(entry.meta);
  const alias = entry?.alias ?? services.get(providerName)?.get(key);
  if (!alias && !generic.get(key)) return undefined;
  return resolveEntry(key, alias, entry?.manual, apiFormat);
}

/** 指定接口明确不提供可调档位时，不能用家族匹配的通用档位回填。 */
export function presetEffortFixed(providerName: string, modelId: string, apiFormat?: ApiFormat): boolean {
  const key = norm(modelId);
  const alias = byProvider.get(providerName)?.get(key)?.alias ?? services.get(providerName)?.get(key);
  const contract = reasoningContract(alias, apiFormat);
  return contract?.wire?.disabled === true || contract?.support?.controls?.length === 0 ||
    contract?.support?.supportedEfforts?.length === 0;
}

/** 由预设生成落库模型对象；无元数据时生成仅含 id 的最小对象。 */
export function modelFromPreset(providerName: string, modelId: string, apiFormat?: ApiFormat): ModelInfo {
  return { id: modelId, source: "preset", ...resolvePresetMeta(providerName, modelId, apiFormat) };
}
