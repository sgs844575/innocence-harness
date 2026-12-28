import type { ModelInfo } from "../../../../shared/ipc";
import type { ModelConfigurationChanges, ModelConfigurationMutation } from "../../../../shared/settingsPatch";
import type { EditorIssue, ModelDraft, ModelEditorContext } from "./modelEditorState";
import { applyModelGroups, groupFlags, groupKeys, hiddenChoice, sameGroup, type GroupKey } from "./modelEditorStateGroups";
import { parseDraft, validateModel } from "./modelEditorStateValidation";

type Result = { mutation?: ModelConfigurationMutation; issue?: EditorIssue };
const thinkingKeys = ["reasoningEfforts", "reasoningParamMap", "defaultReasoningEffort", "reasoningTokenBudget"] as const;
const identity = (key: string): Result => ({ issue: { tab: "identity", field: "id", key } });

function defined<T extends object>(model: T): Partial<T> {
  return Object.fromEntries(Object.entries(model).filter(([, value]) => value !== undefined)) as Partial<T>;
}

/** 只读的宿主提示不进入写入协议，导入的每个模型分别持有独立的配置。 */
function copyModel(model: ModelInfo): ModelInfo {
  const copy = structuredClone(model);
  delete copy.reasoningEffortFixed;
  return copy;
}

function groupChanges(draft: ModelDraft, fields: Partial<ModelInfo>): void {
  for (const key of groupKeys) {
    const restore = draft.restored.has(key);
    if (!draft.touched.has(key) && !restore) continue;
    const hidden = draft[key].some((value) => hiddenChoice(key, value));
    if (!restore || draft.preset?.[key] !== undefined || hidden) {
      Object.assign(fields, { [key]: [...draft[key]] });
    } else {
      // 旧预设只声明了个别开关，恢复其原始形态，其他开关仍保持未指定。
      fields[key] = undefined;
      for (const [flag] of groupFlags(key)) fields[flag] = draft.preset?.[flag];
    }
  }
}

function thinkingChanges(draft: ModelDraft, fields: Partial<ModelInfo>): void {
  const old = draft.initial ?? draft.preset;
  const selection = old?.selectedReasoningEffort;
  const enabled = draft.capabilities.includes("reasoning");
  if (!enabled) {
    if (draft.touched.has("capabilities") || draft.restored.has("capabilities")) {
      for (const key of thinkingKeys) fields[key] = undefined;
      if (selection) fields.selectedReasoningEffort = "";
    }
    return;
  }
  if (draft.restored.has("thinking")) {
    for (const key of thinkingKeys) {
      if (!draft.touched.has(key)) Object.assign(fields, { [key]: draft.preset?.[key] });
    }
  }
  const changedLevels = draft.touched.has("reasoningEfforts");
  if (changedLevels) fields.reasoningEfforts = [...draft.reasoningEfforts];
  if (draft.touched.has("defaultReasoningEffort") || changedLevels) {
    fields.defaultReasoningEffort = draft.defaultReasoningEffort.trim() || undefined;
  }
  if (draft.touched.has("reasoningParamMap") || changedLevels) {
    const mapping = Object.entries(draft.reasoningParamMap)
      .filter(([key, value]) => draft.reasoningEfforts.includes(key) && value.trim())
      .map(([key, value]) => [key, value.trim()]);
    fields.reasoningParamMap = mapping.length ? Object.fromEntries(mapping) : undefined;
  }
  if (selection && (changedLevels || draft.restored.has("thinking")) && !draft.reasoningEfforts.includes(selection)) {
    fields.selectedReasoningEffort = "";
  }
}

function comparable(value: unknown): string | undefined {
  return JSON.stringify(value, (_, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : item);
}

function edit(context: ModelEditorContext, initial: ModelInfo, fields: Partial<ModelInfo>): Result {
  const changes: ModelConfigurationChanges = {};
  const expected: ModelConfigurationChanges = {};
  for (const key of Object.keys(fields) as (keyof ModelConfigurationChanges)[]) {
    const before = initial[key] ?? null;
    const after = fields[key] ?? null;
    if (Array.isArray(before) && Array.isArray(after) && groupKeys.includes(key as GroupKey)
        ? sameGroup(before, after) : comparable(before) === comparable(after)) continue;
    Object.assign(changes, { [key]: after });
    Object.assign(expected, { [key]: before });
  }
  // 宿主清除整组时会一并移除旧投影。要保留的预设开关即使值相同也必须明确给出。
  for (const key of groupKeys) {
    if (changes[key] !== null) continue;
    for (const [flag] of groupFlags(key)) {
      if (fields[flag] === undefined) continue;
      changes[flag] = fields[flag];
      expected[flag] = initial[flag] ?? null;
    }
  }
  if (!Object.keys(changes).length) return {};
  const issue = validateModel(context.profile, { ...initial, ...fields });
  if (issue) return { issue };
  return { mutation: { op: "edit", profileId: context.profile.id, modelId: initial.id, changes, expected } };
}

function imported(candidate: ModelInfo, defaults: Partial<ModelInfo>): ModelInfo {
  const source = candidate;
  const values = defined(defaults);
  // 服务明确关闭思考时，不注入仅对开启思考的模型生效的参数。
  if (source.capabilities ? !source.capabilities.includes("reasoning") : source.reasoning === false) {
    for (const key of thinkingKeys) delete values[key];
  }
  const result: ModelInfo = { ...values, ...defined(source), id: source.id.trim(), source: source.source };
  if (Object.keys(values).some((key) => source[key as keyof ModelInfo] === undefined)) result.dirty = true;
  applyModelGroups(result, source);
  return structuredClone(result);
}

function selection(key: string, modelId?: string): Result {
  return { issue: { tab: "select", field: "selection", key, ...(modelId && { modelId }) } };
}

function batch(context: ModelEditorContext, fields: Partial<ModelInfo>, selected: readonly string[]): Result {
  const existing = new Set(context.profile.models.map((model) => model.id.trim()));
  const pending = new Set(selected.map((id) => id.trim()));
  const models: ModelInfo[] = [];
  for (const candidate of context.candidates ?? []) {
    const id = candidate.id.trim();
    if (!pending.delete(id)) continue;
    if (!id || existing.has(id)) return selection(id ? "duplicate" : "idRequired", id);
    const model = imported(candidate, fields);
    const issue = validateModel(context.profile, model);
    if (issue) return { issue: { ...issue, modelId: id } };
    models.push(copyModel(model));
  }
  if (!models.length || pending.size) return selection("needSelection");
  return { mutation: { op: "add", profileId: context.profile.id, models } };
}

export function prepareMutation(context: ModelEditorContext, draft: ModelDraft, selected: readonly string[]): Result {
  const { mode, profile } = context;
  if (mode !== draft.mode || profile.id !== draft.profileId) return identity("saveFail");
  const id = draft.id.trim();
  if (mode === "import") {
    if (!selected.length) return selection("needSelection");
  } else {
    if (!id) return identity("idRequired");
    if (mode === "add" && profile.models.some((model) => model.id.trim() === id)) return identity("duplicate");
    if (mode === "edit" && (draft.initial?.id !== id || context.model?.id !== id)) return identity("saveFail");
  }
  const parsed = parseDraft(draft);
  if ("issue" in parsed) return parsed;
  const { fields } = parsed;
  groupChanges(draft, fields);
  thinkingChanges(draft, fields);
  if (mode === "import") return batch(context, fields, selected);
  if (draft.initial) return edit(context, draft.initial, fields);

  const preset = draft.preset;
  const model: ModelInfo = { ...defined({ ...preset, ...fields }), id, source: "manual", dirty: true };
  applyModelGroups(model);
  const issue = validateModel(profile, model);
  if (issue) return { issue };
  return { mutation: { op: "add", profileId: profile.id, models: [copyModel(model)] } };
}
