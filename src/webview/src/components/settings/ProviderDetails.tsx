import { useState } from "react";
import { Box, CirclePlus } from "lucide-react";
import { PROVIDER_PRESET_MIRROR, type ProviderProfile } from "../../../../shared/ipc";
import type { HarnessSettingsPatch } from "../../../../shared/settingsPatch";
import { ApiFormatPicker } from "./ApiFormatPicker";
import { Switch } from "../ui/Switch";

export function ProviderDetails({
  t,
  profile,
  active,
  canSetApiKey,
  onSetApiKey,
  onPatchSettings,
  onConfigurationDraft,
}: {
  t: (key: string) => string;
  profile: ProviderProfile;
  active: boolean;
  canSetApiKey: boolean;
  onSetApiKey?: (profileId: string, apiKey: string) => void;
  onPatchSettings: (patch: HarnessSettingsPatch) => void;
  onConfigurationDraft?: () => void;
}): React.JSX.Element {
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [keyDraft, setKeyDraft] = useState<string | null>(null);
  const patchProfile = (changes: Partial<ProviderProfile>): void => {
    onPatchSettings({ providerProfiles: { updates: [{ id: profile.id, changes }] } });
  };
  const fieldRow = "grid min-w-0 grid-cols-[7rem_minmax(0,1fr)] items-start gap-3 max-[1050px]:grid-cols-[90px_minmax(0,1fr)] max-[1050px]:gap-2 max-[600px]:grid-cols-[80px_minmax(0,1fr)]";
  const fieldLabel = "min-w-0 pt-1.5 text-(--color-muted)";
  const input =
    "h-8 min-w-0 w-full rounded-md border border-(--color-border) bg-(--color-surface) px-2.5 py-1.5 outline-none text-(--color-foreground) placeholder:text-(--color-faint) focus:border-(--color-accent)";

  return (
    <>
      <div className="flex items-center gap-2.5">
        <span className="min-w-0 flex-1 truncate font-bold text-(--color-foreground-strong)">
          {profile.name || profile.kind}
        </span>
        {active && (
          <span className="rounded-full bg-(--color-selected) px-1.5 py-0.5 leading-none text-(--color-muted)">
            {t("settings.models.active")}
          </span>
        )}
        <Switch
          checked={profile.enabled}
          onChange={(enabled) => patchProfile({ enabled })}
          label={t("settings.models.enabled")}
        />
      </div>

      <div className="mt-4 space-y-3">
        <div className={fieldRow}>
          <span className={fieldLabel}>{t("settings.models.name")}</span>
          <input
            value={nameDraft ?? profile.name}
            onChange={(event) => setNameDraft(event.target.value)}
            onBlur={() => {
              if (nameDraft !== null && nameDraft.trim() !== profile.name) {
                onConfigurationDraft?.();
                patchProfile({ name: nameDraft.trim() });
              }
              setNameDraft(null);
            }}
            aria-label={t("settings.models.name")}
            className={input}
          />
        </div>
        <div className={fieldRow}>
          <span className={fieldLabel}>{t("settings.models.baseURL")}</span>
          <input
            value={urlDraft ?? profile.baseURL}
            onChange={(event) => {
              onConfigurationDraft?.();
              setUrlDraft(event.target.value);
            }}
            onBlur={() => {
              if (urlDraft !== null && urlDraft.trim() !== profile.baseURL) {
                onConfigurationDraft?.();
                patchProfile({ baseURL: urlDraft.trim() });
              }
              setUrlDraft(null);
            }}
            placeholder="https://api.example.com/v1"
            aria-label={t("settings.models.baseURL")}
            className={`${input} font-mono`}
          />
        </div>
        <ApiFormatPicker profile={profile} label={t("settings.models.apiFormat")} onChange={(apiFormat) => {
          onConfigurationDraft?.();
          patchProfile({ apiFormat });
        }} />
        <div className={fieldRow}>
          <span className={fieldLabel}>{t("settings.models.apiKey")}</span>
          <div className="flex min-w-0 items-center gap-2">
            <input
              value={keyDraft ?? profile.apiKey}
              onChange={(event) => {
                onConfigurationDraft?.();
                setKeyDraft(event.target.value);
              }}
              placeholder={t("settings.models.apiKey.notConfigured")}
              aria-label={t("settings.models.apiKey")}
              disabled={!canSetApiKey}
              className={`${input} font-mono`}
            />
            <button
              type="button"
              disabled={!canSetApiKey}
              onClick={() => {
                onConfigurationDraft?.();
                const apiKey = keyDraft ?? profile.apiKey;
                onSetApiKey?.(profile.id, apiKey);
                setKeyDraft(apiKey);
              }}
              className="h-8 shrink-0 rounded-md bg-(--color-brand) px-3 text-(--color-inverse) transition-opacity duration-(--duration-fast) hover:opacity-80 disabled:opacity-30 motion-reduce:transition-none"
            >
              {t("settings.models.save")}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

export function ProviderColumn({
  t,
  profiles,
  selectedId,
  addingProvider,
  onSelect,
  onToggleAdding,
  onAdd,
}: {
  t: (key: string) => string;
  profiles: ProviderProfile[];
  selectedId: string | null;
  addingProvider: boolean;
  onSelect: (id: string) => void;
  onToggleAdding: () => void;
  onAdd: (preset: (typeof PROVIDER_PRESET_MIRROR)[number] | null) => void;
}): React.JSX.Element {
  return (
    <div
      data-testid="model-provider-column"
      className="flex w-56 shrink-0 flex-col border-r border-(--color-hairline) p-2 max-[1050px]:max-h-48 max-[1050px]:w-full max-[1050px]:flex-row max-[1050px]:flex-wrap max-[1050px]:gap-2 max-[1050px]:overflow-y-auto max-[1050px]:border-r-0 max-[1050px]:border-b max-[1050px]:border-(--color-hairline)"
    >
      <div data-testid="model-provider-list" className="scrollbar-thin flex min-w-0 flex-1 flex-col gap-px overflow-y-auto max-[1050px]:max-h-32 max-[1050px]:w-full max-[1050px]:flex-none max-[1050px]:flex-row max-[1050px]:flex-wrap max-[1050px]:gap-1">
        {profiles.map((profile) => (
          <button
            key={profile.id}
            type="button"
            onClick={() => onSelect(profile.id)}
            aria-pressed={selectedId === profile.id}
            title={profile.name || profile.kind}
            className={`flex h-9 w-full min-w-0 max-w-full shrink-0 items-center gap-2 rounded-md px-2.5 text-left max-[1050px]:w-auto ${
              selectedId === profile.id
                ? "bg-(--color-selected) font-medium text-(--color-foreground-strong)"
                : "text-(--color-muted) hover:bg-(--color-hover)"
            }`}
          >
            <Box size={13} className="shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{profile.name || profile.kind}</span>
            <span
              aria-label={profile.enabled ? t("settings.models.enabled") : t("settings.models.disabled")}
              title={profile.enabled ? t("settings.models.enabled") : t("settings.models.disabled")}
              className={`size-1.5 shrink-0 rounded-full ${profile.enabled ? "bg-(--color-tool-ok)" : "bg-(--color-faint)"}`}
            />
          </button>
        ))}
      </div>
      <button
        type="button"
        onClick={onToggleAdding}
        aria-expanded={addingProvider}
        className="mt-1 flex h-9 shrink-0 items-center gap-2 rounded-md px-2.5 text-left text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground)"
      >
        <CirclePlus size={13} className="shrink-0" aria-hidden />
        {t("settings.models.addProvider")}
      </button>
      {addingProvider && (
        <div className="dropdown-in mt-1 max-h-64 overflow-y-auto rounded-md border border-(--color-hairline) bg-(--color-surface) p-1" data-state="open">
          {PROVIDER_PRESET_MIRROR.map((preset) => (
            <button key={preset.name} type="button" onClick={() => onAdd(preset)} className="flex w-full items-center rounded px-2 py-1.5 text-left text-(--color-foreground) hover:bg-(--color-hover)">
              {preset.name}
            </button>
          ))}
          <div className="mx-1 my-1 h-px bg-(--color-hairline)" />
          <button type="button" onClick={() => onAdd(null)} className="flex w-full items-center rounded px-2 py-1.5 text-left text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground)">
            {t("settings.models.customProvider")}
          </button>
        </div>
      )}
    </div>
  );
}
