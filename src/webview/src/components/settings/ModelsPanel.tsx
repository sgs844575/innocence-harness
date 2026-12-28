// 模型设置面板：供应商选择与详情、独立连接测试、每模型单价编辑。
// 纯受控：所有写入经 diffSettingsSnapshot 生成可 rebase 补丁交给 onPatchSettings。
import { useCallback, useEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import {
  PROVIDER_PRESET_MIRROR,
  type HarnessSettings,
  type ModelConnectionResult,
  type ModelInfo,
  type ModelPrices,
  type ProviderProfile,
} from "../../../../shared/ipc";
import { diffSettingsSnapshot } from "../../../../shared/settingsPatch";
import type { HarnessSettingsPatch } from "../../../../shared/settingsPatch";
import { AddModelDialog } from "./AddModelDialog";
import { ImportModelsDialog } from "./ImportModelsDialog";
import { ModelRatesDialog } from "./ModelRatesDialog";
import { ModelConnectionSection } from "./ModelConnectionSection";
import { ModelRateList } from "./ModelRateList";
import { ProviderColumn, ProviderDetails } from "./ProviderDetails";
import { useProviderEditor, useProviderKeyDraft, useSelectedProvider, type ProviderEditor, type SaveProviderKey } from "./useProviderKeyDraft";
import { useModelConnectionRequest, type ModelConnectionView } from "./modelConnectionView";

interface Props {
  t: (key: string) => string;
  settings: HarnessSettings;
  providerEditor?: ProviderEditor;
  onPatchSettings: (patch: HarnessSettingsPatch) => void;
  /** 保存供应商 API 密钥；缺省 = 不支持。 */
  onSetApiKey?: SaveProviderKey;
  /** 从供应商拉取模型清单（宿主 listProviderModels + enrichModels）。 */
  onFetchModels?: (profile: ProviderProfile) => Promise<ModelInfo[]>;
  /** 测试用户选择的配置与模型；缺省 = 不显示测试入口。 */
  onTestConnection?: (profileId: string, modelId: string) => Promise<ModelConnectionResult>;
  /** 保存指定模型的每百万 token 单价；缺省 = 不显示单价编辑。 */
  onSaveModelRates?: (profileId: string, modelId: string, prices: ModelPrices) => Promise<void>;
  /** 智能配置：按模型名称匹配内置模型清单（null = 未命中/不支持）。 */
  onMatchModel?: (profile: ProviderProfile, modelId: string) => Promise<ModelInfo | null>;
}

export function ModelsPanel({ t, settings, providerEditor, onPatchSettings, onSetApiKey, onFetchModels, onTestConnection, onSaveModelRates, onMatchModel }: Props): React.JSX.Element {
  const profiles = settings.profiles;
  const editor = useProviderEditor(profiles, providerEditor);
  const selected = useSelectedProvider(editor, profiles, settings.activeProfileId);
  const [addingProvider, setAddingProvider] = useState(false);
  const [addingModel, setAddingModel] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [fetchFailed, setFetchFailed] = useState(false);
  const [noNewModels, setNoNewModels] = useState(false);
  const [importing, setImporting] = useState<ModelInfo[] | null>(null);
  const fetchSequence = useRef(0);
  const fetchReset = useCallback(() => {
    fetchSequence.current += 1;
    setFetching(false);
    setFetchFailed(false);
    setNoNewModels(false);
    setImporting(null);
  }, []);
  useEffect(() => () => { fetchSequence.current += 1; }, []);
  const connection = useModelConnectionRequest();
  const testButton = useRef<HTMLButtonElement>(null);
  const keyDraft = useProviderKeyDraft(editor, selected, onSetApiKey);
  const requestBlocked = Boolean(keyDraft.state) || connection.pending || fetching;
  const [testModelId, setTestModelId] = useState<string>(() => settings.activeModel || selected?.models[0]?.id || "");
  const [ratesModel, setRatesModel] = useState<ModelInfo | null>(null);
  const reset = connection.reset;
  const initialConnectionInput = useRef(true);
  useEffect(() => {
    if (initialConnectionInput.current) {
      initialConnectionInput.current = false;
      return;
    }
    reset();
  }, [selected?.id, selected?.apiKey, selected?.baseURL, selected?.apiFormat, testModelId, reset]);

  useEffect(() => {
    const target = selected?.models.find((model) => model.id === testModelId) ?? selected?.models[0];
    if ((target?.id ?? "") !== testModelId) setTestModelId(target?.id ?? "");
  }, [selected, testModelId]);

  const selectedProfileIdRef = useRef(selected?.id);
  selectedProfileIdRef.current = selected?.id;

  const fetchModels = useCallback((): void => {
    const profile = selected;
    if (!profile || !onFetchModels || requestBlocked) return;
    reset();
    const current = ++fetchSequence.current;
    const existing = new Set(profile.models.map((model) => model.id));
    setFetching(true);
    setFetchFailed(false);
    setNoNewModels(false);
    void onFetchModels(profile)
      .then((fetched) => {
        if (fetchSequence.current !== current || selectedProfileIdRef.current !== profile.id) return;
        const fresh = fetched.filter((model) => !existing.has(model.id));
        setImporting(fresh.length > 0 ? fresh : null);
        setNoNewModels(fresh.length === 0);
      })
      .catch(() => {
        if (fetchSequence.current !== current || selectedProfileIdRef.current !== profile.id) return;
        setFetchFailed(true);
      })
      .finally(() => {
        if (fetchSequence.current === current) setFetching(false);
      });
  }, [onFetchModels, selected, requestBlocked, reset]);

  const commit = (next: HarnessSettings): void => onPatchSettings(diffSettingsSnapshot(settings, next));
  const mutateProfile = (id: string, changes: Partial<ProviderProfile>): void =>
    commit({ ...settings, profiles: profiles.map((p) => (p.id === id ? { ...p, ...changes } : p)) });

  const selectProfile = (id: string): void => {
    if (selected?.id === id) return;
    fetchReset();
    editor.select(id);
  };

  const addProvider = (preset: (typeof PROVIDER_PRESET_MIRROR)[number] | null): void => {
    const id = `${preset?.kind ?? "custom"}-${Date.now().toString(36)}`;
    const profile: ProviderProfile = preset
      ? {
          id,
          name: preset.name,
          kind: preset.kind,
          apiKey: "",
          baseURL: preset.baseURL,
          enabled: true,
          models: preset.models.map((modelId) => ({ id: modelId, name: modelId, source: "preset" as const })),
          preset: true,
        }
      : {
          id,
          name: t("settings.models.customProvider"),
          kind: "openai",
          apiKey: "",
          baseURL: "",
          enabled: true,
          models: [],
        };
    commit({ ...settings, profiles: [...profiles, profile] });
    selectProfile(id);
    setAddingProvider(false);
  };

  const deleteProvider = (id: string): void => {
    fetchReset();
    const remaining = profiles.filter((p) => p.id !== id);
    const next: HarnessSettings = { ...settings, profiles: remaining };
    if (settings.activeProfileId === id) {
      next.activeProfileId = remaining[0]?.id ?? "";
      next.activeModel = remaining[0]?.models[0]?.id ?? "";
    }
    commit(next);
    if (selected?.id === id) editor.select(remaining[0]?.id);
  };

  const addModel = (model: ModelInfo): void => {
    if (!selected || selected.models.some((item) => item.id === model.id)) return;
    mutateProfile(selected.id, { models: [...selected.models, model] });
    setAddingModel(false);
  };

  const deleteModel = (model: ModelInfo): void => {
    if (!selected) return;
    const active = settings.activeProfileId === selected.id && settings.activeModel === model.id;
    const models = selected.models.filter((item) => item.id !== model.id);
    mutateProfile(selected.id, { models });
    if (active) onPatchSettings({ activeModel: models[0]?.id ?? "" });
    if (testModelId === model.id) setTestModelId(models[0]?.id ?? "");
  };

  const importModels = (models: ModelInfo[]): void => {
    if (!selected) return;
    mutateProfile(selected.id, { models: [...selected.models, ...models] });
    setImporting(null);
    setNoNewModels(false);
  };

  const testConnection = (): void => {
    if (!selected || !onTestConnection || requestBlocked) return;
    const target = selected.models.find((model) => model.id === testModelId) ?? selected.models[0];
    if (!target) return;
    fetchReset();
    void connection.run(async (): Promise<ModelConnectionView> => {
      const result = await onTestConnection(selected.id, target.id);
      return result.ok
        ? { kind: "success", modelId: result.modelId, latencyMs: result.latencyMs }
        : { kind: "failure", code: result.code };
    });
  };

  const activeModelId = settings.activeProfileId === selected?.id ? settings.activeModel : "";

  return (
    <div data-testid="models-panel" className="flex min-h-[560px] overflow-hidden rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised) max-[1050px]:min-h-0 max-[1050px]:flex-col">
      <ProviderColumn
        t={t}
        profiles={profiles}
        selectedId={selected?.id ?? null}
        addingProvider={addingProvider}
        onSelect={selectProfile}
        onToggleAdding={() => setAddingProvider((value) => !value)}
        onAdd={addProvider}
      />

      {selected ? (
        <div data-testid="model-provider-details" className="w-full min-w-0 flex-1 p-4 max-[600px]:p-3">
          <ProviderDetails
            key={selected.id}
            t={t}
            profile={selected}
            active={settings.activeProfileId === selected.id}
            keyDraft={keyDraft}
            onKeySaved={() => testButton.current?.focus()}
            requestPending={connection.pending || fetching}
            onPatchSettings={onPatchSettings}
            onConfigurationDraft={() => {
              reset();
              fetchReset();
            }}
          />
          <div className="mt-5 space-y-3 border-t border-(--color-hairline) pt-3">
            {onTestConnection && (
              <ModelConnectionSection
                t={t}
                models={selected.models}
                targetId={testModelId}
                buttonRef={testButton}
                pending={connection.pending}
                blocked={requestBlocked}
                receipt={connection.receipt}
                onSelectTarget={(id) => {
                  connection.reset();
                  setTestModelId(id);
                }}
                onTest={testConnection}
              />
            )}
            {fetchFailed && (
              <div role="alert" className="text-(--color-tool-err)">
                {t("settings.models.fetch.failed")} · {t("settings.models.fetch.failedDetail")}
              </div>
            )}
            <ModelRateList
              t={t}
              models={selected.models}
              activeModelId={activeModelId}
              canEditRates={Boolean(onSaveModelRates)}
              canFetch={Boolean(onFetchModels)}
              fetchBlocked={requestBlocked}
              fetching={fetching}
              noNewModels={noNewModels}
              busy={connection.pending || fetching}
              onFetch={fetchModels}
              onAdd={() => setAddingModel(true)}
              onActivate={(modelId) => onPatchSettings({ activeProfileId: selected.id, activeModel: modelId })}
              onEditRates={setRatesModel}
              onDelete={deleteModel}
            />
            <div className="flex justify-end border-t border-(--color-hairline) pt-3">
              <button
                type="button"
                disabled={keyDraft.saving}
                onClick={() => deleteProvider(selected.id)}
                className="flex h-8 items-center gap-1.5 rounded-md border border-(--color-tool-err)/40 px-3 text-(--color-tool-err) enabled:hover:bg-(--color-tool-err)/10 disabled:cursor-not-allowed disabled:opacity-(--state-disabled-opacity)"
              >
                <Trash2 size={13} />
                {t("settings.models.deleteProvider")}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="grid flex-1 place-items-center p-6 text-(--color-muted)">{t("settings.models.empty")}</div>
      )}
      {addingModel && selected && (
        <AddModelDialog
          t={t}
          onClose={() => setAddingModel(false)}
          onSave={addModel}
          onMatch={onMatchModel ? (modelId) => onMatchModel(selected, modelId) : undefined}
        />
      )}
      {importing && selected && (
        <ImportModelsDialog t={t} models={importing} onClose={() => setImporting(null)} onImport={importModels} />
      )}
      {ratesModel && selected && onSaveModelRates && (
        <ModelRatesDialog
          t={t}
          model={ratesModel}
          onClose={() => setRatesModel(null)}
          onSave={async (prices) => {
            await onSaveModelRates(selected.id, ratesModel.id, prices);
            setRatesModel(null);
          }}
        />
      )}
    </div>
  );
}
