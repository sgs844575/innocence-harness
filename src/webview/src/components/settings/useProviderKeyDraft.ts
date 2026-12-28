import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { ProviderProfile } from "../../../../shared/ipc";

type KeyDraft = { value: string; state: "unsaved" | "saving" | "failed" };
export type SaveProviderKey = (profileId: string, apiKey: string) => Promise<void>;

// 每个窗口独立持有。只有模型面板订阅编辑状态，提交给宿主的设置快照不夹带草稿。
function createProviderEditor() {
  const drafts = new Map<string, KeyDraft>();
  const listeners = new Set<() => void>();
  let confirmed = new Set<string>();
  let selectedId: string | undefined;
  const publish = () => listeners.forEach((listener) => listener());

  function update(id: string, next?: KeyDraft) {
    if (next) drafts.set(id, next);
    else drafts.delete(id);
    publish();
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    selectedId: () => selectedId,
    draft: (id: string) => drafts.get(id),
    select(id: string | undefined) {
      if (selectedId === id) return;
      selectedId = id;
      publish();
    },
    retain(profiles: readonly ProviderProfile[]) {
      const ids = new Set(profiles.map(({ id }) => id));
      const before = drafts.size;
      for (const id of drafts.keys()) if (!ids.has(id)) drafts.delete(id);
      // 刚点击新增时，先到达的其他设置回执可能还不含新编号。只清除已确认过的选择。
      const removed = selectedId !== undefined && confirmed.has(selectedId) && !ids.has(selectedId);
      confirmed = ids;
      if (removed) selectedId = undefined;
      if (removed || before !== drafts.size) publish();
    },
    dispose() {
      selectedId = undefined;
      confirmed.clear();
      drafts.clear();
      listeners.clear();
    },
    edit({ id, apiKey }: ProviderProfile, value: string) {
      if (drafts.get(id)?.state === "saving") return;
      update(id, value === apiKey ? undefined : { value, state: "unsaved" });
    },
    async save({ id, apiKey }: ProviderProfile, commit: SaveProviderKey) {
      const current = drafts.get(id);
      if (current?.state === "saving") return;
      const request: KeyDraft = { value: current?.value ?? apiKey, state: "saving" };
      update(id, request);
      // 同编号的配置可能已删除又新建，只有原请求仍在时才能应用回执。
      try {
        await commit(id, request.value);
      } catch {
        if (drafts.get(id) === request) update(id, { value: request.value, state: "failed" });
        return;
      }
      if (drafts.get(id) === request) update(id);
    },
  };
}

export type ProviderEditor = ReturnType<typeof createProviderEditor>;

export function useProviderEditor(profiles: readonly ProviderProfile[] | undefined, existing?: ProviderEditor): ProviderEditor {
  const local = useRef<ProviderEditor | null>(null);
  if (!existing && !local.current) local.current = createProviderEditor();
  const editor = existing ?? local.current!;
  useLayoutEffect(() => {
    if (!existing && profiles) editor.retain(profiles);
  }, [editor, existing, profiles]);
  useLayoutEffect(() => {
    if (!existing) return () => editor.dispose();
  }, [editor, existing]);
  return editor;
}

export function useSelectedProvider(editor: ProviderEditor, profiles: readonly ProviderProfile[], activeId: string) {
  const id = useSyncExternalStore(editor.subscribe, editor.selectedId, editor.selectedId);
  const selected = profiles.find((profile) => profile.id === (id ?? activeId)) ?? profiles[0] ?? null;
  useLayoutEffect(() => {
    if (!id && selected) editor.select(selected.id);
  }, [editor, id, selected]);
  return selected;
}

export function useProviderKeyDraft(editor: ProviderEditor, profile: ProviderProfile | null, commit?: SaveProviderKey) {
  const read = () => profile ? editor.draft(profile.id) : undefined;
  const draft = useSyncExternalStore(editor.subscribe, read, read);
  const saving = draft?.state === "saving";

  return {
    value: draft?.value ?? profile?.apiKey ?? "",
    state: draft?.state,
    saving,
    editable: Boolean(commit) && !saving,
    edit(value: string) {
      if (profile && commit) editor.edit(profile, value);
    },
    save() {
      if (profile && commit) return editor.save(profile, commit);
    },
  };
}
