import { Check, Info, WandSparkles } from "lucide-react";
import { useState, type KeyboardEvent } from "react";
import type { ModelInfo } from "../../../../shared/ipc";
import { updateDraft, type EditorIssue, type EditorMode, type ModelDraft } from "./modelEditorState";

type Translate = (key: string) => string;
type Field = "id" | "name" | "group" | "contextWindow" | "maxInput" | "maxOutput" |
  "priceInput" | "priceCachedInput" | "priceOutput";
const limits = ["contextWindow", "maxInput", "maxOutput"] as const;
const rates = ["priceInput", "priceCachedInput", "priceOutput"] as const;

function ImportHelp({ t }: { t: Translate }) {
  return <div role="note" className="model-editor-notice">
    <Info size={15} strokeWidth={1.5} aria-hidden />
    <span>{t("settings.models.editor.importHelp")}</span>
  </div>;
}

export function ModelEditorBasics({ t, mode, draft, onChange, onMatch, hint, issue }: {
  t: Translate;
  mode: EditorMode;
  draft: ModelDraft;
  onChange: (draft: ModelDraft) => void;
  onMatch?: () => void;
  hint: string;
  issue?: EditorIssue;
}) {
  const label = (key: string) => t(`settings.models.editor.${key}`);
  function field(key: Field, placeholder: string, inputMode: "text" | "numeric" | "decimal" = "text") {
    const invalid = issue?.field === key;
    const readOnly = key === "id" && mode === "edit";
    return <label key={key} className="min-w-0">
      <span className="model-editor-label">{label(key === "name" ? "nameModel" : key)}</span>
      <input
        className={`model-editor-input ${key === "name" || key === "group" ? "" : "font-mono"}`}
        value={draft[key]} onChange={(event) => onChange(updateDraft(draft, { [key]: event.target.value }))}
        data-field={key} name={key} readOnly={readOnly} title={readOnly ? draft.id : undefined}
        aria-invalid={invalid} aria-describedby={invalid ? "model-editor-error" : undefined}
        placeholder={label(placeholder)} inputMode={inputMode} autoComplete="off" spellCheck={false}
      />
    </label>;
  }
  return <div className="model-editor-stack model-editor-airy">
    {mode === "import" ? <ImportHelp t={t} /> : (
      <div className="model-editor-stack">
        <div className="flex min-w-0 items-end gap-2">
          <div className="min-w-0 flex-1">{field("id", "modelPlaceholder")}</div>
          {mode === "add" && <button
            type="button" onClick={onMatch} disabled={!onMatch || hint === "load"}
            className="model-editor-button model-editor-soft model-editor-match"
          >
            <WandSparkles size={14} strokeWidth={1.5} aria-hidden />{label("smart")}
          </button>}
        </div>
        {mode === "add" && <p className="model-editor-note" role="status" data-testid="smart-match-hint">
          {label(hint)}
        </p>}
        <div className="model-editor-columns model-editor-duo">
          {field("name", "useId")}
          {field("group", "optional")}
        </div>
      </div>
    )}
    {(["limits", "rates"] as const).map((group) => (
      <section key={group} className="model-editor-stack model-editor-tight model-editor-section">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-semibold">{label(group)}</h3>
          <span className="model-editor-note">{label(group === "limits" ? "tokens" : "unit")}</span>
        </div>
        <div className="model-editor-columns model-editor-limits">
          {group === "limits" ? limits.map((key) => field(key, "unspecified", "numeric")) :
            rates.map((key) => field(key, "missing", "decimal"))}
        </div>
        <p className="model-editor-note">{label(`${group}Hint`)}</p>
      </section>
    ))}
  </div>;
}

export function ModelEditorSelection({ t, candidates, selected, onChange, issue }: {
  t: Translate;
  candidates: ModelInfo[];
  selected: string[];
  onChange: (selected: string[]) => void;
  issue?: EditorIssue;
}) {
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState("");
  const visible = candidates.filter((model) => model.id.toLowerCase().includes(query.trim().toLowerCase()));
  const active = visible.some(({ id }) => id === cursor) ? cursor : visible[0]?.id;
  const checked = new Set(selected);
  const all = visible.length > 0 && visible.every(({ id }) => checked.has(id));
  const toggle = (items: ModelInfo[], remove: boolean) => {
    const next = new Set(checked);
    for (const { id } of items) {
      if (remove) next.delete(id);
      else next.add(id);
    }
    onChange(candidates.filter(({ id }) => next.has(id)).map(({ id }) => id));
  };
  const navigate = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.nativeEvent.isComposing) return;
    let next: number;
    switch (event.key) {
      case "ArrowDown": next = (index + 1) % visible.length; break;
      case "ArrowUp": next = (index + visible.length - 1) % visible.length; break;
      case "Home": next = 0; break;
      case "End": next = visible.length - 1; break;
      case "Enter":
        if (event.ctrlKey || event.metaKey) return;
        event.preventDefault();
        event.currentTarget.click();
        return;
      default: return;
    }
    event.preventDefault();
    (event.currentTarget.parentElement?.children[next] as HTMLElement | undefined)?.focus();
  };
  return <div className="model-editor-stack">
    <ImportHelp t={t} />
    <input
      aria-label={t("settings.models.editor.searchId")} placeholder={t("settings.models.editor.searchId")}
      className="model-editor-input font-mono" data-field="selection" autoComplete="off" spellCheck={false}
      aria-invalid={Boolean(issue)} aria-describedby={issue && "model-editor-error"}
      value={query} onChange={(event) => setQuery(event.target.value)}
    />
    <div className="model-editor-stack model-editor-tight">
      <div className="flex items-center justify-between gap-2">
        <span role="status" className="text-(--model-editor-readable)">
          {t("settings.models.editor.selected")} {selected.length} / {candidates.length}
        </span>
        <button
          type="button" className="model-editor-button model-editor-soft model-editor-select-all"
          disabled={!visible.length} onClick={() => toggle(visible, all)}
        >{t(all ? "settings.models.editor.none" : "settings.models.editor.all")}</button>
      </div>
      <div className="model-editor-import-list scrollbar-thin">
        {visible.length === 0 && <p className="model-editor-note">{t("settings.models.editor.noResults")}</p>}
        {visible.map((model, index) => <button
          type="button" key={model.id} className="model-editor-button model-editor-chip"
          aria-label={model.id} aria-pressed={checked.has(model.id)} tabIndex={active === model.id ? 0 : -1}
          onFocus={() => setCursor(model.id)} onKeyDown={(event) => navigate(event, index)}
          onClick={() => toggle([model], checked.has(model.id))}
        >
          <span className="model-editor-check" aria-hidden>
            {checked.has(model.id) && <Check size={13} strokeWidth={1.5} />}
          </span>
          <span className="min-w-0 flex-1 truncate font-mono" title={model.id}>{model.id}</span>
          {model.contextWindow !== undefined &&
            <span className="model-editor-tag">{model.contextWindow} {t("settings.models.editor.tokens")}</span>}
        </button>)}
      </div>
    </div>
  </div>;
}
