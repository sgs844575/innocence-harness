import { Check, CircleAlert, Info, RotateCcw } from "lucide-react";
import type { EditorIssue, ModelDraft } from "./modelEditorState";

export interface AdvancedFields {
  t: (key: string) => string;
  draft: ModelDraft;
  issue?: EditorIssue;
  onChange: (next: ModelDraft) => void;
}

export function editorField(field: keyof ModelDraft, issue?: EditorIssue) {
  const invalid = issue?.field === field;
  return {
    "data-field": field,
    "aria-invalid": invalid,
    "aria-describedby": invalid ? "model-editor-error" : undefined,
  };
}

export function EditorChip({ label, pressed, onToggle }: {
  label: string;
  pressed: boolean;
  onToggle: () => void;
}): React.JSX.Element {
  return (
    <button type="button" className="model-editor-button model-editor-chip" aria-pressed={pressed} onClick={onToggle}>
      <span className="model-editor-check" aria-hidden>
        {pressed && <Check size={13} strokeWidth={1.5} />}
      </span>
      {label}
    </button>
  );
}

export function EditorHeading({ title, tag, restore, onRestore, inherited }: {
  title: string;
  tag?: string;
  restore: string;
  onRestore: () => void;
  inherited?: boolean;
}): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <h3 className="font-semibold">{title}</h3>
      {tag && <span className="model-editor-tag">{tag}</span>}
      <button type="button" className="model-editor-button model-editor-follow" disabled={inherited} onClick={onRestore}>
        <RotateCcw size={12} strokeWidth={1.5} aria-hidden />
        {restore}
      </button>
    </div>
  );
}

export function EditorNotice({ children, error = false }: { children: string; error?: boolean }): React.JSX.Element {
  const Icon = error ? CircleAlert : Info;
  return (
    <div className="model-editor-notice" role={error ? "alert" : "note"}>
      <Icon size={15} strokeWidth={1.5} aria-hidden className={error ? "text-(--color-tool-err)" : "text-(--model-editor-readable)"} />
      <span>{children}</span>
    </div>
  );
}
