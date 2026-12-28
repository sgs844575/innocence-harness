import { useState, type KeyboardEvent } from "react";
import { BrainCircuit, Check, ChevronDown } from "lucide-react";
import { reasoningLevelIssue } from "@innocenceharness/harness-providers";
import type { HarnessSettings } from "../../../../shared/ipc";
import type { HarnessSettingsPatch } from "../../../../shared/settingsPatch";
import { Popover } from "../ui/Popover";

interface Props {
  t: (key: string) => string;
  settings: HarnessSettings | null;
  onPatchSettings: (patch: HarnessSettingsPatch) => void;
}

function currentModel(settings: HarnessSettings | null) {
  if (!settings) return {};
  const profiles = settings.profiles.filter((item) => item.id === settings.activeProfileId);
  if (profiles.length !== 1 || !profiles[0].enabled) return {};
  const matches = profiles[0].models.filter((model) => model.id === settings.activeModel);
  return matches.length === 1 ? { profile: profiles[0], model: matches[0] } : {};
}

function moveFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
  const options = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="option"]');
  if (!options?.length) return;
  const last = options.length - 1;
  const next = event.key === "Home" ? 0 : event.key === "End" ? last :
    event.key === "ArrowDown" ? (index + 1) % options.length :
    event.key === "ArrowUp" ? (index + last) % options.length : undefined;
  if (next === undefined) return;
  event.preventDefault();
  options[next].focus();
}

/** 空字符串表示用户选择跟随模型，缺失才沿用旧的全局设置。 */
export function ThinkingEffortPicker({ t, settings, onPatchSettings }: Props): React.JSX.Element {
  const [openedFor, setOpenedFor] = useState<string>();
  const { profile, model } = currentModel(settings);
  const target = JSON.stringify([settings?.activeProfileId, model?.id]);
  const supported = model?.capabilities?.includes("reasoning") ?? model?.reasoning;
  const levels = model?.reasoningEfforts ?? ["low", "high", "max"];
  const issue = (value?: string) => profile && model && reasoningLevelIssue(profile, model, value || model.defaultReasoningEffort);
  const choices = ["", ...levels].filter((value) => !issue(value));
  const disabled = !model || supported === false || model.reasoningEffortFixed || !levels.length || !choices.length;
  const allowed = (value?: string) => value && (!model?.reasoningEfforts || levels.includes(value)) ? value : "";
  const selected = allowed(model?.selectedReasoningEffort) ||
    (model?.selectedReasoningEffort === undefined && !model?.defaultReasoningEffort && !issue(settings?.reasoningEffort)
      ? allowed(settings?.reasoningEffort) : "");
  const labelFor = (value: string) => !value ? t("settings.models.editor.default") :
    ["off", "low", "medium", "high", "max"].includes(value) ? t(`reasoning.effort.${value}`) : value;
  const label = model?.reasoningEffortFixed && supported !== false ? labelFor("") :
    disabled ? t("settings.models.editor.notSupported") : labelFor(selected || model?.defaultReasoningEffort || "");
  const problem = issue(selected);
  const help = model?.reasoningEffortFixed ? t("settings.models.editor.fixed") :
    problem && supported !== false ? t(`settings.models.editor.${problem}`) : label;
  const checked = choices.indexOf(selected);

  function select(value: string) {
    setOpenedFor(undefined);
    if (disabled || !model || !settings || value === model.selectedReasoningEffort || !choices.includes(value)) return;
    onPatchSettings({ modelConfiguration: {
      op: "edit", profileId: settings.activeProfileId, modelId: model.id,
      changes: { selectedReasoningEffort: value },
      expected: { selectedReasoningEffort: model.selectedReasoningEffort ?? null },
    } });
  }

  return (
    <Popover
      open={!disabled && openedFor === target}
      onOpenChange={(open) => setOpenedFor(open ? target : undefined)}
      contentClassName="scrollbar-thin max-h-[min(360px,var(--radix-popover-content-available-height))] w-48 max-w-[var(--radix-popover-content-available-width)] overflow-y-auto p-1"
      trigger={
        <button
          type="button"
          disabled={disabled}
          aria-label={t("reasoning.effort")}
          aria-description={help}
          aria-haspopup="listbox"
          title={help}
          data-thinking-label={label}
          className="flex min-w-0 max-w-36 items-center gap-1.5 rounded-(--radius-control-sm) px-1.5 py-1 text-(--color-foreground) outline-none enabled:hover:bg-(--color-hover) focus-visible:ring-1 focus-visible:ring-(--color-accent) disabled:text-(--color-muted) max-[575px]:gap-1 max-[575px]:px-1"
        >
          <BrainCircuit size={14} strokeWidth={1.5} className="shrink-0 text-(--color-muted)" />
          <span className="truncate">{label}</span>
          <ChevronDown size={12} strokeWidth={1.5} className="shrink-0 text-(--color-faint)" />
        </button>
      }
    >
      <div role="listbox" aria-label={t("reasoning.effort")}>
        {choices.map((value, index) => (
          <button
            key={value}
            type="button"
            role="option"
            tabIndex={index === Math.max(0, checked) ? 0 : -1}
            aria-selected={index === checked}
            title={labelFor(value)}
            onKeyDown={(event) => moveFocus(event, index)}
            onClick={() => select(value)}
            className="flex w-full items-center gap-2 rounded-(--radius-control-sm) px-2.5 py-1.5 text-left text-(--color-muted) outline-none hover:bg-(--color-hover) focus-visible:bg-(--color-selected) aria-selected:text-(--color-foreground)"
          >
            <span className="truncate">{labelFor(value)}</span>
            {index === checked && <Check size={14} strokeWidth={1.5} className="ml-auto shrink-0 text-(--color-accent)" />}
          </button>
        ))}
      </div>
    </Popover>
  );
}
