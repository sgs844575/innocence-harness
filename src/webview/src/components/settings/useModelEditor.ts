import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ModelInfo, ProviderProfile } from "../../../../shared/ipc";
import type { ModelConfigurationMutation } from "../../../../shared/settingsPatch";
import {
  createDraft, matchDraft, prepareMutation, restoreDraftGroup, restoreDraftReasoning,
  type EditorIssue, type EditorTab, type ModelDraft, type ModelEditorContext,
} from "./modelEditorState";

export interface ModelEditorActions {
  context: ModelEditorContext;
  onSave: (mutation: ModelConfigurationMutation) => Promise<void>;
  onClose: () => void;
  onMatch?: (modelId: string) => Promise<ModelInfo | null>;
}

export function availableModels(fetched: ModelInfo[], profile: ProviderProfile): ModelInfo[] {
  const seen = new Set(profile.models.map((model) => model.id.trim()));
  const result: ModelInfo[] = [];
  for (const model of fetched) {
    const id = model.id.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push({ ...model, id });
  }
  return result;
}

type Restore = Parameters<typeof restoreDraftGroup>[1] | "thinking";

function changedGroup(before: ModelDraft, after: ModelDraft, key: Restore) {
  if (key !== "thinking") return before[key] !== after[key];
  return !after.capabilities.includes("reasoning") || before.reasoningEfforts !== after.reasoningEfforts ||
    before.reasoningParamMap !== after.reasoningParamMap || before.reasoningTokenBudget !== after.reasoningTokenBudget ||
    before.defaultReasoningEffort !== after.defaultReasoningEffort;
}

export function useModelEditor({ context, onSave, onClose, onMatch }: ModelEditorActions) {
  const firstTab = context.mode === "import" ? "select" : "identity";
  const [tab, setTab] = useState<EditorTab>(firstTab);
  const [draft, setDraft] = useState(() => createDraft(context));
  const [candidates] = useState(() => availableModels(context.candidates ?? [], context.profile));
  const [selected, setSelected] = useState(() => candidates.map(({ id }) => id));
  const [issue, setIssue] = useState<EditorIssue>();
  const [hint, setHint] = useState("smartHint");
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const active = useRef(true);
  const request = useRef(0);
  const editMatch = useRef(onMatch);
  editMatch.current = onMatch;
  const editId = context.mode === "edit" ? context.model?.id : undefined;
  const reference = useRef<"pending" | "ready" | "failed">(editId && onMatch ? "pending" : "ready");
  const pending = useRef(new Set<Restore>());
  const [waiting, setWaiting] = useState(false);

  // 窗体按服务、模式和模型重新挂载。旧请求不能结束或更新新窗体。
  useLayoutEffect(() => {
    active.current = true;
    return () => { active.current = false; request.current++; };
  }, []);
  const loadReference = useCallback(async () => {
    if (!editId || !editMatch.current) return;
    const token = ++request.current;
    reference.current = "pending";
    // 恢复操作等待真实参照。失败时保留原组，只有确认未命中才允许清除自定义值。
    try {
      const match = await editMatch.current(editId);
      if (token !== request.current) return;
      if (match && match.id !== editId) throw new Error();
      reference.current = "ready";
      const restore = Array.from(pending.current);
      setDraft((current) => {
        let next = match ? matchDraft(current, match) : current;
        for (const key of restore) {
          next = key === "thinking" ? restoreDraftReasoning(next) : restoreDraftGroup(next, key);
        }
        return next;
      });
    } catch {
      if (token !== request.current) return;
      reference.current = "failed";
      const [key] = pending.current;
      if (key) {
        const tab = key === "thinking" ? "thinking" : "capabilities";
        setIssue({ tab, field: key === "thinking" ? "reasoningEfforts" : key, key: "matchFail" });
        setTab(tab);
      }
    } finally {
      if (token === request.current) {
        pending.current.clear();
        setWaiting(false);
      }
    }
  }, [editId]);
  useEffect(() => {
    // 新服务名或接口可能对应另一套预设。过期回执不覆盖已经输入的字段。
    if (editId) void loadReference();
    else setHint("smartHint");
    return () => { request.current++; };
  }, [loadReference, editId, context.profile.name, context.profile.apiFormat]);

  function reset() {
    if (busy.current) return;
    if (context.mode === "add") request.current++;
    pending.current.clear();
    setWaiting(false);
    setHint("smartHint");
    setTab(firstTab);
    setIssue(undefined);
    setSelected(candidates.map(({ id }) => id));
    const fresh = createDraft(context);
    setDraft(context.mode === "edit" && draft.preset ? matchDraft(fresh, draft.preset) : fresh);
    setRevision((n) => n + 1);
  }

  function change(next: ModelDraft) {
    if (busy.current) return;
    if (next.id.trim() !== draft.id.trim()) {
      request.current++;
      setHint("smartHint");
    }
    setIssue(undefined);
    if (reference.current !== "ready") {
      const restore = Array.from(next.restored).find((key) => !draft.restored.has(key));
      if (restore) {
        pending.current.add(restore);
        setWaiting(true);
        if (reference.current === "failed") void loadReference();
        return;
      }
      for (const key of pending.current) {
        if (changedGroup(draft, next, key)) pending.current.delete(key);
      }
      setWaiting(pending.current.size > 0);
    }
    setDraft(next);
  }

  async function match() {
    if (busy.current || !onMatch || hint === "load") return;
    const id = draft.id.trim();
    if (!id) {
      setIssue({ tab: "identity", field: "id", key: "idRequired" });
      return;
    }
    setHint("load");
    setIssue(undefined);
    const token = ++request.current;
    try {
      const value = await onMatch(id);
      if (token !== request.current) return;
      if (value?.id === id) {
        setDraft((current) => matchDraft(current, value));
        setHint("matched");
      } else {
        setHint("noMatch");
      }
    } catch {
      if (token === request.current) setHint("matchFail");
    }
  }

  function close() {
    if (!active.current || busy.current) return;
    active.current = false;
    request.current++;
    onClose();
  }

  async function save() {
    if (!active.current || busy.current || hint === "load" || pending.current.size) return;
    const result = prepareMutation(context, draft, selected);
    if (result.issue) {
      setIssue(result.issue);
      setTab(result.issue.tab);
      return;
    }
    if (!result.mutation) return close();
    busy.current = true;
    setSaving(true);
    setIssue(undefined);
    try {
      await onSave(result.mutation);
    } catch {
      if (!active.current) return;
      busy.current = false;
      setSaving(false);
      setIssue({ tab, field: "save", key: "saveFail" });
      return;
    }
    busy.current = false;
    close();
  }

  function select(ids: string[]) {
    if (busy.current) return;
    setIssue(undefined);
    setSelected(ids);
  }

  return {
    tab, setTab, draft, candidates, selected, issue, hint, revision, saving, waiting,
    change, match: onMatch ? match : undefined, select, reset, save, close,
  };
}
