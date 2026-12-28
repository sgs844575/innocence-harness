import { useCallback, useEffect, useRef, useState } from "react";
import type { ModelInfo, ProviderProfile } from "../../../../shared/ipc";
import type { HarnessSettingsPatch, ModelConfigurationMutation } from "../../../../shared/settingsPatch";
import type { ModelEditorContext } from "./modelEditorState";
import { availableModels } from "./useModelEditor";

type Target = { context: ModelEditorContext; returnFocus: HTMLButtonElement } |
  { remove: ModelInfo; profile: ProviderProfile; returnFocus: HTMLButtonElement };

interface Inputs {
  selected?: ProviderProfile | null;
  onFetchModels?: (profile: ProviderProfile) => Promise<ModelInfo[]>;
  onSaveModelConfiguration?: (mutation: ModelConfigurationMutation) => Promise<void>;
  onPatchSettings: (patch: HarnessSettingsPatch) => void;
  resetConnection: () => void;
}

/** 拉取和弹窗固定服务来源。保存交给宿主按标识合并，不回写打开时的整张模型列表。 */
export function useModelListEditor({
  selected, onFetchModels, onSaveModelConfiguration, onPatchSettings, resetConnection,
}: Inputs) {
  const [target, setTarget] = useState<Target>();
  const [fetchState, setFetchState] = useState<"pending" | "failed" | "empty">();
  const [receipt, setReceipt] = useState<string>();
  const addButton = useRef<HTMLButtonElement>(null);
  const latest = useRef(selected);
  latest.current = selected;
  const sequence = useRef(0);
  const clear = useCallback(() => {
    sequence.current++;
    setReceipt(undefined);
    setFetchState(undefined);
  }, []);
  // 同一服务的地址或密钥保存回执只能让旧拉取失效，不能丢掉随后打开的模型草稿。
  useEffect(() => { setTarget(undefined); }, [selected?.id]);
  useEffect(() => {
    clear();
    return () => { sequence.current++; };
  }, [selected?.id, selected?.name, selected?.apiFormat, selected?.baseURL, selected?.apiKey, clear]);

  useEffect(() => {
    if (!receipt) return;
    const timer = window.setTimeout(() => setReceipt(undefined), 2400);
    return () => window.clearTimeout(timer);
  }, [receipt]);

  async function fetchModels(returnFocus: HTMLButtonElement) {
    if (!selected || !onFetchModels || fetchState === "pending") return;
    resetConnection();
    const request = ++sequence.current;
    setFetchState("pending");
    setReceipt(undefined);
    try {
      const fetched = await onFetchModels(selected);
      const profile = latest.current;
      if (request !== sequence.current || !profile || profile.id !== selected.id) return;
      const candidates = availableModels(fetched, profile);
      setFetchState(candidates.length ? undefined : "empty");
      if (candidates.length) setTarget({ context: { mode: "import", profile, candidates }, returnFocus });
    } catch {
      if (request === sequence.current) setFetchState("failed");
    }
  }

  function open(returnFocus: HTMLButtonElement, model?: ModelInfo) {
    if (!selected) return;
    setReceipt(undefined);
    setTarget({ context: { mode: model ? "edit" : "add", profile: selected, model }, returnFocus });
  }

  function confirmRemoval(returnFocus: HTMLButtonElement, remove: ModelInfo) {
    if (!selected) return;
    setReceipt(undefined);
    setTarget({ remove, profile: selected, returnFocus });
  }

  async function save(mutation: ModelConfigurationMutation) {
    const request = sequence.current;
    if (!target || mutation.profileId !== latest.current?.id) throw new Error("Model profile changed");
    if (onSaveModelConfiguration) await onSaveModelConfiguration(mutation);
    else await onPatchSettings({ modelConfiguration: mutation });
    if (request !== sequence.current) return;
    resetConnection();
    setFetchState(undefined);
    setReceipt(mutation.op === "remove" ? "removed" :
      "context" in target && target.context.mode === "import" ? "importDone" : "saved");
  }

  const owner = target && ("context" in target ? target.context.profile : target.profile);
  return {
    target: owner?.id === selected?.id ? target : undefined, open, confirmRemoval, save, addButton, receipt,
    close: () => setTarget((current) => current === target ? undefined : current),
    fetchModels, clear, fetching: fetchState === "pending", fetchFailed: fetchState === "failed",
    noNewModels: fetchState === "empty",
  };
}
