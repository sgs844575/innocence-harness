import type { ModelInfo, ProviderProfile } from "../../../../shared/ipc";
import { initialRateValue, type RateValues } from "./modelRates";
import {
  declaresGroup, displayGroups, groupKeys, hiddenChoice, sameGroup, updateGroup, type GroupKey, type GroupValues,
} from "./modelEditorStateGroups";

export { parseParameters, validReasoningLevel } from "./modelEditorStateValidation";
export { prepareMutation } from "./modelEditorStateMutation";

export type EditorMode = "add" | "edit" | "import";
export type EditorTab = "select" | "identity" | "capabilities" | "thinking" | "params";
export interface EditorIssue {
  tab: EditorTab;
  field: string;
  key: string;
  modelId?: string;
  level?: string;
}
export interface ModelEditorContext {
  mode: EditorMode;
  profile: ProviderProfile;
  model?: ModelInfo;
  candidates?: ModelInfo[];
}

interface DraftValues extends GroupValues, RateValues {
  id: string;
  name: string;
  group: string;
  contextWindow: string;
  maxInput: string;
  maxOutput: string;
  reasoningTokenBudget: string;
  defaultReasoningEffort: string;
  reasoningEfforts: string[];
  reasoningParamMap: Record<string, string>;
  customParameters: string;
}

export interface ModelDraft extends DraftValues {
  mode: EditorMode;
  profileId: string;
  initial?: ModelInfo;
  preset?: ModelInfo;
  touched: ReadonlySet<keyof DraftValues>;
  restored: ReadonlySet<GroupKey | "thinking">;
}

const thinkingKeys = ["reasoningEfforts", "defaultReasoningEffort", "reasoningTokenBudget", "reasoningParamMap"] as const;

function thinkingValues(model: Partial<ModelInfo>) {
  const levels = model.reasoningEfforts ?? ["low", "high", "max"];
  return {
    reasoningEfforts: [...levels],
    defaultReasoningEffort: model.defaultReasoningEffort ?? "",
    reasoningTokenBudget: model.reasoningTokenBudget?.toString() ?? "",
    reasoningParamMap: { ...model.reasoningParamMap },
  };
}

function values(model: Partial<ModelInfo>): DraftValues {
  return {
    id: model.id ?? "", name: model.name ?? "", group: model.group ?? "",
    contextWindow: model.contextWindow?.toString() ?? "",
    maxInput: model.maxInput?.toString() ?? "",
    maxOutput: model.maxOutput?.toString() ?? "",
    priceInput: initialRateValue(model.priceInput),
    priceCachedInput: initialRateValue(model.priceCachedInput),
    priceOutput: initialRateValue(model.priceOutput),
    customParameters: model.customParameters ? JSON.stringify(model.customParameters, null, 2) : "",
    ...displayGroups(model),
    ...thinkingValues(model),
  };
}

const editableFields = Object.keys(values({})) as (keyof DraftValues)[];

export function createDraft(context: ModelEditorContext): ModelDraft {
  const initial = context.mode === "edit" && context.model ? structuredClone(context.model) : undefined;
  const preset = initial?.source === "preset" && !initial.dirty ? initial : undefined;
  return {
    ...values(initial ?? {}), mode: context.mode, profileId: context.profile.id, initial, preset,
    touched: new Set(), restored: new Set(),
  };
}

function alignLevels(draft: ModelDraft): void {
  const allowed = new Set(draft.reasoningEfforts);
  if (!allowed.has(draft.defaultReasoningEffort)) draft.defaultReasoningEffort = "";
  draft.reasoningParamMap = Object.fromEntries(Object.entries(draft.reasoningParamMap).filter(([key]) => allowed.has(key)));
}

export function isDraftGroupOverridden(draft: ModelDraft, key: GroupKey): boolean {
  if (draft.touched.has(key)) return true;
  const { initial, preset } = draft;
  if (!initial || draft.restored.has(key)) return false;
  if (preset && declaresGroup(preset, key)) return !sameGroup(draft[key], displayGroups(preset)[key]);
  return declaresGroup(initial, key);
}

export function restoreDraftGroup(draft: ModelDraft, key: GroupKey): ModelDraft {
  const touched = new Set(draft.touched);
  touched.delete(key);
  const original = displayGroups(draft.preset ?? {})[key];
  const group = updateGroup(key, draft[key], original);
  return { ...draft, [key]: group, touched, restored: new Set(draft.restored).add(key) };
}

export function restoreDraftReasoning(draft: ModelDraft): ModelDraft {
  const touched = new Set(draft.touched);
  for (const key of thinkingKeys) touched.delete(key);
  return {
    ...draft, ...thinkingValues(draft.preset ?? {}),
    touched, restored: new Set(draft.restored).add("thinking"),
  };
}

/** 重新匹配时只替换未触碰的值，另一个标识的自动填入项不能被继承。 */
function applyMatch(draft: ModelDraft, preset?: ModelInfo): ModelDraft {
  const next = { ...draft, preset };
  const incoming = values(preset ?? {});
  for (const key of editableFields) {
    if (key !== "id" && !draft.touched.has(key)) Object.assign(next, { [key]: incoming[key] });
  }
  for (const key of groupKeys) {
    if (!draft.touched.has(key)) continue;
    const keep = draft[key].filter((value) => !hiddenChoice(key, value));
    const extra = incoming[key].filter((value) => hiddenChoice(key, value));
    Object.assign(next, { [key]: [...keep, ...extra] });
  }
  if (draft.touched.has("reasoningEfforts")) alignLevels(next);
  return next;
}

export function matchDraft(draft: ModelDraft, match: ModelInfo): ModelDraft {
  if (draft.mode === "import" || !draft.id.trim() || draft.id.trim() !== match.id) return draft;
  const preset = structuredClone(match);
  if (draft.mode === "add") return applyMatch(draft, preset);
  // 编辑模式的异步结果只用于“跟随预设”，不以当前目录内容覆盖用户原配置。
  let next: ModelDraft = { ...draft, preset };
  for (const key of groupKeys) if (draft.restored.has(key)) next = restoreDraftGroup(next, key);
  if (draft.restored.has("thinking")) {
    const fresh = thinkingValues(preset);
    for (const key of thinkingKeys) if (!draft.touched.has(key)) Object.assign(next, { [key]: fresh[key] });
    if (draft.touched.has("reasoningEfforts")) alignLevels(next);
  }
  return next;
}

export function updateDraft(draft: ModelDraft, changes: Partial<ModelDraft>): ModelDraft {
  const changingId = draft.mode === "add" && changes.id !== undefined && draft.id.trim() !== changes.id.trim();
  const base = changingId && draft.preset ? applyMatch(draft) : draft;
  const touched = new Set(base.touched);
  const restored = new Set(base.restored);
  const next = { ...base, touched, restored };
  for (const key of editableFields) {
    if (key === "id") {
      if (draft.mode === "add" && changes.id !== undefined) next.id = changes.id;
      continue;
    }
    if (changes[key] === undefined) continue;
    touched.add(key);
    Object.assign(next, { [key]: changes[key] });
  }
  for (const key of groupKeys) {
    if (!changes[key]) continue;
    restored.delete(key);
    Object.assign(next, { [key]: updateGroup(key, base[key], changes[key]) });
  }
  if (changes.reasoningEfforts) {
    next.reasoningEfforts = [...changes.reasoningEfforts];
    alignLevels(next);
  } else if (changes.reasoningParamMap) {
    next.reasoningParamMap = { ...changes.reasoningParamMap };
  }
  return next;
}
