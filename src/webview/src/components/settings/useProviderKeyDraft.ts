import { useState } from "react";
import type { ProviderProfile } from "../../../../shared/ipc";

type KeyDraft = { value: string; state: "unsaved" | "saving" | "failed" };
export type SaveProviderKey = (profileId: string, apiKey: string) => Promise<void>;

// 宿主按配置 ID 发请求。草稿仅用于编辑，保存回执也只更新发起保存的供应商。
export function useProviderKeyDraft(profile: ProviderProfile | null, commit?: SaveProviderKey) {
  const [drafts, setDrafts] = useState(new Map<string, KeyDraft>());
  const draft = profile ? drafts.get(profile.id) : undefined;
  const saving = draft?.state === "saving";

  function update(id: string, next?: KeyDraft) {
    setDrafts((current) => {
      const result = new Map(current);
      if (next) result.set(id, next);
      else result.delete(id);
      return result;
    });
  }

  function edit(value: string) {
    if (!profile || !commit || saving) return;
    update(profile.id, value === profile.apiKey ? undefined : { value, state: "unsaved" });
  }

  async function save() {
    if (!profile || !commit || saving) return;
    const value = draft?.value ?? profile.apiKey;
    update(profile.id, { value, state: "saving" });
    try {
      await commit(profile.id, value);
      update(profile.id);
    } catch {
      update(profile.id, { value, state: "failed" });
    }
  }

  return {
    value: draft?.value ?? profile?.apiKey ?? "",
    state: draft?.state,
    saving,
    editable: Boolean(commit) && !saving,
    edit,
    save,
  };
}
