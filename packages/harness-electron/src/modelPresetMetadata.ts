import { isDeepStrictEqual } from "node:util";
import type { ApiFormat } from "@innocenceharness/harness-providers";
import { normalizeReasoningEfforts, syncModelCapabilities, tokenCount } from "./modelConfiguration";
import type { PresetModelMeta } from "./modelPresets";

interface Limits {
  contextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
}

interface Support {
  supportedEfforts?: string[];
  defaultEffort?: string;
  controls?: { kind: string; values?: string[]; default?: string }[];
}

interface CatalogFields {
  name?: string;
  family?: string;
  inputModalities?: PresetModelMeta["inputModalities"];
  outputModalities?: PresetModelMeta["outputModalities"];
}

export interface CatalogModel extends CatalogFields, Limits {
  id: string;
  ownedBy?: string;
  capabilities?: string[];
  reasoning?: Support;
}

export interface CatalogAlias extends CatalogFields {
  providerId: string;
  modelId: string;
  apiModelId?: string;
  limits?: Limits;
  capabilities?: { add?: string[]; remove?: string[]; force?: string[] };
  reasoningContracts?: Record<string, { support?: Support; wire?: { disabled?: boolean } }>;
}

type Input = NonNullable<PresetModelMeta["inputModalities"]>[number];
type Output = NonNullable<PresetModelMeta["outputModalities"]>[number];
type Capability = NonNullable<PresetModelMeta["capabilities"]>[number];
type Native = NonNullable<PresetModelMeta["nativeCapabilities"]>[number];

// 目录将多媒体支持同时表示为模态和能力。服务端的显式模态优先，删除项不再从规范表补回。
function modalities<T extends string>(
  base: T[] | undefined,
  override: T[] | undefined,
  flags: ReadonlySet<string>,
  delta: CatalogAlias["capabilities"],
  mapping: [string, T][],
): Set<T> {
  const values = new Set(override ?? base);
  for (const [key, value] of mapping) {
    if (delta?.remove?.includes(key)) values.delete(value);
    else if (flags.has(key) && (!override || delta?.add?.includes(key))) values.add(value);
  }
  return values;
}

function reasoning(meta: PresetModelMeta, support: Support | undefined): void {
  const control = support?.controls?.find((item) => item.kind === "effort");
  const list = normalizeReasoningEfforts(support?.supportedEfforts ?? control?.values);
  const initial = support?.defaultEffort ?? control?.default;
  if (list?.length) meta.reasoningEfforts = list;
  if (initial && (!meta.reasoningEfforts || meta.reasoningEfforts.includes(initial))) meta.defaultReasoningEffort = initial;
}

/** 同一服务的不同接口可单独声明思考支持。未选接口时只采用各接口一致的声明。 */
export function reasoningContract(alias: CatalogAlias | undefined, format: ApiFormat | undefined) {
  const contracts = Object.entries(alias?.reasoningContracts ?? {});
  if (format) return contracts.find(([key]) => key.endsWith(`-${format}`))?.[1];
  const first = contracts[0]?.[1];
  if (contracts.every(([, item]) => item.wire?.disabled === first?.wire?.disabled &&
    isDeepStrictEqual(item.support, first?.support))) return first;
  return undefined;
}

/** 只投影可声明的字段。定价、协议操作和自定义请求参数均不由目录写入。 */
export function presetMetadata(
  model: CatalogModel | undefined,
  alias?: CatalogAlias,
  manual: PresetModelMeta = {},
  apiFormat?: ApiFormat,
): PresetModelMeta {
  const meta: PresetModelMeta = {};
  const name = manual.name ?? alias?.name ?? model?.name;
  const group = manual.group ?? alias?.family ?? model?.family;
  const limits = alias?.limits;
  const window = tokenCount(manual.contextWindow ?? limits?.contextWindow ?? model?.contextWindow);
  const input = tokenCount(manual.maxInput ?? limits?.maxInputTokens ?? model?.maxInputTokens, window);
  const output = tokenCount(manual.maxOutput ?? limits?.maxOutputTokens ?? model?.maxOutputTokens, window);
  if (name) meta.name = name;
  if (group) meta.group = group;
  if (window) meta.contextWindow = window;
  if (input) meta.maxInput = input;
  if (output) meta.maxOutput = output;

  const delta = alias?.capabilities;
  const flags = new Set(delta?.force ?? model?.capabilities);
  for (const flag of delta?.add ?? []) flags.add(flag);
  for (const flag of delta?.remove ?? []) flags.delete(flag);
  const inputs = modalities<Input>(model?.inputModalities, alias?.inputModalities, flags, delta, [
    ["image-recognition", "image"], ["audio-recognition", "audio"], ["video-recognition", "video"],
  ]);
  if (flags.has("file-input")) inputs.add("document");
  if (manual.vision) inputs.add("image");
  const outputs = modalities<Output>(model?.outputModalities, alias?.outputModalities, flags, delta, [
    ["image-generation", "image"], ["audio-generation", "audio"], ["video-generation", "video"], ["embedding", "vector"],
  ]);
  if (inputs.size && !model?.inputModalities && !alias?.inputModalities) inputs.add("text");
  if (inputs.size || alias?.inputModalities || model?.inputModalities) meta.inputModalities = [...inputs];
  if (outputs.size || alias?.outputModalities || model?.outputModalities) meta.outputModalities = [...outputs];

  const capabilities = new Set<Capability>();
  const native = new Set<Native>();
  for (const value of inputs) if (value !== "text") native.add(value);
  for (const [key, value] of [
    ["function-call", "tools"], ["structured-output", "structuredOutput"], ["reasoning", "reasoning"],
    ["embedding", "embedding"], ["rerank", "rerank"], ["computer-use", "computerUse"],
  ] as const) {
    if (flags.has(key)) capabilities.add(value);
  }
  if (manual.tools) capabilities.add("tools");
  const contract = reasoningContract(alias, apiFormat);
  const support = contract?.support;
  if (contract?.wire?.disabled || delta?.remove?.includes("reasoning")) {
    capabilities.delete("reasoning");
    meta.reasoning = false;
  } else if (manual.reasoning || support?.controls?.length || (!delta?.force && model?.reasoning)) {
    capabilities.add("reasoning");
  }
  if (capabilities.has("reasoning")) {
    // 空控制项表示服务未提供可调级别，保留模型自身的思考能力，不回填其他接口的级别。
    reasoning(meta, support?.controls || support?.supportedEfforts ? support : { ...model?.reasoning, ...support });
  }
  for (const key of ["tools", "structuredOutput", "reasoning"] as const) {
    if (capabilities.has(key)) native.add(key);
  }
  if (native.size) meta.nativeCapabilities = [...native];
  // 旧目录不单列流式和系统消息。只有确知是对话模型时，才在能力组内保留原有默认值。
  const chat = (!meta.inputModalities || inputs.has("text")) && (!meta.outputModalities || outputs.has("text"))
    && !capabilities.has("embedding") && !capabilities.has("rerank");
  if (chat && (capabilities.size || flags.size)) {
    capabilities.add("streaming");
    capabilities.add("systemMessage");
  }
  if (capabilities.size) meta.capabilities = [...capabilities];
  return syncModelCapabilities(meta);
}
