import { ArrowRight, Plus, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState } from "react";
import { Select } from "../ui/Select";
import { EditorChip, EditorHeading, EditorNotice, editorField, type AdvancedFields } from "./ModelEditorControls";
import { restoreDraftReasoning, updateDraft, validReasoningLevel } from "./modelEditorState";

const PRESETS = ["off", "low", "medium", "high", "max"];

export function ModelEditorThinking(props: AdvancedFields): React.JSX.Element {
  const { draft, issue, onChange, t } = props;
  const [level, setLevel] = useState("");
  const [invalid, setInvalid] = useState(false);
  const errorId = useId();
  const input = useRef<HTMLInputElement>(null);
  const focusAfterEnable = useRef(false);
  const enabled = draft.capabilities.includes("reasoning");
  const levels = draft.reasoningEfforts;

  // 只有从本页显式启用时才移焦，其他页的能力切换不触碰焦点。
  useLayoutEffect(() => {
    if (!enabled || !focusAfterEnable.current) return;
    focusAfterEnable.current = false;
    input.current?.focus();
  }, [enabled]);

  if (!enabled) {
    const invalidField = issue?.field === "save" ? undefined : issue?.field;
    return (
      <div className="model-editor-stack">
        <EditorNotice>{t("thinkingOff")}</EditorNotice>
        <div>
          <button type="button" className="model-editor-button model-editor-soft"
            data-field={invalidField} aria-describedby={invalidField && "model-editor-error"}
            onClick={() => {
              focusAfterEnable.current = true;
              onChange(updateDraft(draft, { capabilities: [...draft.capabilities, "reasoning"] }));
            }}>
            {t("enableReasoning")}
          </button>
        </div>
      </div>
    );
  }

  function changeLevels(reasoningEfforts: string[]) {
    setInvalid(false);
    onChange(updateDraft(draft, { reasoningEfforts }));
  }

  function togglePreset(name: string) {
    const next = levels.some((item) => item.toLowerCase() === name)
      ? levels.filter((item) => item.toLowerCase() !== name)
      : [...levels, name];
    changeLevels([
      ...PRESETS.flatMap((preset) => next.filter((item) => item.toLowerCase() === preset)),
      ...next.filter((item) => !PRESETS.includes(item.toLowerCase())),
    ]);
  }

  function addLevel() {
    input.current?.focus();
    const next = level.trim();
    if (!validReasoningLevel(next) || levels.some((item) => item.toLowerCase() === next.toLowerCase())) {
      setInvalid(true);
      return;
    }
    setLevel("");
    changeLevels([...levels, next]);
  }

  const field = editorField("reasoningEfforts", issue);
  return (
    <div className="model-editor-stack model-editor-airy">
      <section className="model-editor-stack model-editor-tight">
        <EditorHeading title={t("levels")} restore={t("follow")} onRestore={() => {
          setLevel("");
          setInvalid(false);
          onChange(restoreDraftReasoning(draft));
        }} />
        <div className="flex flex-wrap gap-2" role="group" aria-label={t("levels")}>
          {PRESETS.map((name) => (
            <EditorChip key={name} label={t(name)} pressed={levels.some((item) => item.toLowerCase() === name)}
              onToggle={() => togglePreset(name)} />
          ))}
        </div>
        <div className="flex min-w-0 items-center gap-2">
          <input
            ref={input} className="model-editor-input flex-1 font-mono" value={level}
            autoComplete="off" spellCheck={false} aria-label={t("customLevel")} placeholder={t("customLevel")}
            data-field={field["data-field"]}
            aria-invalid={invalid || field["aria-invalid"]}
            aria-describedby={invalid ? errorId : field["aria-describedby"]}
            onChange={(event) => { setLevel(event.target.value); setInvalid(false); }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing ||
                  event.nativeEvent.keyCode === 229) return;
              event.preventDefault();
              addLevel();
            }}
          />
          <button type="button" className="model-editor-button model-editor-soft" onClick={addLevel}>
            <Plus size={14} strokeWidth={1.5} aria-hidden />
            {t("addLevel")}
          </button>
        </div>
        {invalid && <p role="alert" id={errorId} className="text-(--color-tool-err)">{t("badLevel")}</p>}
        <p className="model-editor-note">{t("levelHint")}</p>
      </section>

      <section className="model-editor-stack model-editor-tight model-editor-section">
        <div className="model-editor-columns model-editor-duo">
          <div className="model-editor-default-level" role="group" aria-label={t("def")}
            {...editorField("defaultReasoningEffort", issue)}>
            <span className="model-editor-label">{t("def")}</span>
            <Select
              fullWidth keyboardNavigation ariaLabel={t("def")} value={draft.defaultReasoningEffort}
              options={[
                { value: "", label: t("default") },
                ...levels.map((value) => ({ value, label: PRESETS.includes(value) ? t(value) : value })),
              ]}
              onChange={(value) => onChange(updateDraft(draft, { defaultReasoningEffort: value }))}
            />
          </div>
          <label>
            <span className="model-editor-label">{t("budget")}</span>
            <input className="model-editor-input font-mono" inputMode="numeric" spellCheck={false}
              value={draft.reasoningTokenBudget} placeholder={t("optional")} autoComplete="off"
              {...editorField("reasoningTokenBudget", issue)}
              onChange={(event) => onChange(updateDraft(draft, { reasoningTokenBudget: event.target.value }))}
            />
          </label>
        </div>
        <p className="model-editor-note">{t("budgetHint")}</p>
      </section>

      <LevelMappings {...props} remove={(name) => {
        changeLevels(levels.filter((item) => item !== name));
        input.current?.focus();
      }} />
    </div>
  );
}

function LevelMappings({ t, draft, issue, onChange, remove }: AdvancedFields & { remove: (name: string) => void }): React.JSX.Element {
  const { reasoningParamMap: map, reasoningEfforts: levels } = draft;
  const target = issue?.level && levels.includes(issue.level) ? issue.level : levels[0];
  return (
    <section className="model-editor-stack model-editor-section model-editor-mappings">
      <h3 className="font-semibold">{t("map")}</h3>
      <p className="model-editor-note">{t("mapNote")}</p>
      {levels.map((name) => {
        const label = `${t("remLevel")} ${name}`;
        return (
          <div key={name} className="model-editor-map-row">
            <span className="truncate font-mono" title={name}>{name}</span>
            <ArrowRight size={14} strokeWidth={1.5} aria-hidden />
            <input
              className="model-editor-input font-mono" aria-label={`${t("map")} ${name}`}
              placeholder={name} value={Object.hasOwn(map, name) ? map[name] : ""}
              autoComplete="off" spellCheck={false}
              {...(name === target && editorField("reasoningParamMap", issue))}
              onChange={(event) => onChange(updateDraft(draft, {
                reasoningParamMap: { ...map, [name]: event.target.value },
              }))}
            />
            <button type="button" className="model-editor-button model-editor-icon"
              aria-label={label} title={label} onClick={() => remove(name)}>
              <X size={15} strokeWidth={1.5} aria-hidden />
            </button>
          </div>
        );
      })}
    </section>
  );
}
