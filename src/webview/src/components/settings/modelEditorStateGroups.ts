import type { ModelInfo } from "../../../../shared/ipc";

export const groupKeys = ["inputModalities", "outputModalities", "capabilities", "nativeCapabilities"] as const;
export type GroupKey = (typeof groupKeys)[number];
export type GroupValues = Required<Pick<ModelInfo, GroupKey>>;

const flags = {
  inputModalities: { vision: "image", audio: "audio", video: "video", pdf: "document" },
  outputModalities: {},
  capabilities: {
    tools: "tools", parallelTools: "parallelTools", reasoning: "reasoning", streaming: "streaming",
    structuredOutput: "structuredOutput", systemMessage: "systemMessage",
  },
  nativeCapabilities: { webSearch: "webSearch" },
} as const;
type Flag = { [K in GroupKey]: keyof (typeof flags)[K] }[GroupKey];

const defaults: GroupValues = {
  inputModalities: ["text"], outputModalities: ["text"],
  capabilities: ["tools", "streaming", "systemMessage"], nativeCapabilities: [],
};

export function groupFlags(key: GroupKey): [Flag, string][] {
  return Object.entries(flags[key]) as [Flag, string][];
}

export function declaresGroup(model: ModelInfo | undefined, key: GroupKey): boolean {
  return model?.[key] !== undefined || groupFlags(key).some(([flag]) => model?.[flag] !== undefined);
}

/** 单个旧开关只覆盖对应选项，显式组（包括空集合）优先于旧开关。 */
function resolveGroup<K extends GroupKey>(
  key: K, model: Partial<ModelInfo>, fallback: GroupValues[K],
): GroupValues[K] {
  if (model[key]) return [...model[key]] as GroupValues[K];
  const values = new Set<string>(fallback);
  for (const [flag, value] of groupFlags(key)) {
    if (model[flag] === true) values.add(value);
    if (model[flag] === false) values.delete(value);
  }
  if (key === "capabilities") {
    if (model.tools === false && model.parallelTools === undefined) values.delete("parallelTools");
    if (model.parallelTools === true && model.tools === undefined) values.add("tools");
    if (model.reasoning === undefined && (model.reasoningEfforts?.length || model.defaultReasoningEffort || model.selectedReasoningEffort ||
        model.reasoningTokenBudget || model.reasoningParamMap)) values.add("reasoning");
  }
  return [...values] as GroupValues[K];
}

/** 仅用于显示。未改动的缺省值不随表单提交。 */
export function displayGroups(model: Partial<ModelInfo>): GroupValues {
  const specialized = model.capabilities?.some((key) => key === "embedding" || key === "rerank");
  return {
    inputModalities: resolveGroup("inputModalities", model, defaults.inputModalities),
    outputModalities: resolveGroup("outputModalities", model, specialized ? [] : defaults.outputModalities),
    capabilities: resolveGroup("capabilities", model, defaults.capabilities),
    nativeCapabilities: resolveGroup("nativeCapabilities", model, defaults.nativeCapabilities),
  };
}

export function hiddenChoice(key: GroupKey, value: string): boolean {
  return (key === "outputModalities" && value === "vector") ||
    (key === "capabilities" && ["embedding", "rerank", "computerUse"].includes(value));
}

/** 勾选并行自动启用工具，取消工具同时撤下并行。界面未列出的能力不能被误删。 */
export function updateGroup<K extends GroupKey>(
  key: K, previous: GroupValues[K], next: GroupValues[K],
): GroupValues[K] {
  const values = new Set<string>(next);
  for (const value of previous) if (hiddenChoice(key, value)) values.add(value);
  if (key === "capabilities" && values.has("parallelTools") && !values.has("tools")) {
    if ((previous as string[]).includes("parallelTools")) values.delete("parallelTools");
    else values.add("tools");
  }
  return [...values] as GroupValues[K];
}

export function sameGroup(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value) => right.includes(value));
}

/** 导入时先取服务原有组；只有组缺失时才在缺省值上逐项套用服务的旧版标记。 */
export function applyModelGroups(model: ModelInfo, original?: ModelInfo): void {
  if (model.parallelTools && model.tools === undefined) model.tools = true;
  for (const key of groupKeys) {
    const group = model[key];
    if (!group) continue;
    const values: string[] = original ? resolveGroup(key, original, group) : group;
    Object.assign(model, { [key]: values });
    for (const [flag, value] of groupFlags(key)) model[flag] = values.includes(value);
  }
}
