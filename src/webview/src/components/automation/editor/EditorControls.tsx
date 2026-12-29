import { CircleAlert, CircleCheck, Info, TriangleAlert } from "lucide-react";
import type { ReactNode } from "react";
import type { Editor } from "./useAutomationEditor";

export function marker(field: string, issue?: string) {
  return {
    "data-editor-field": field,
    "data-testid": "automation-editor-" + field,
    "aria-invalid": issue ? true : undefined,
    "aria-describedby": issue ? "automation-error-" + field : undefined,
  };
}

export function FieldError({ editor, field }: { editor: Editor; field: string }) {
  const issue = editor.errors[field];
  if (!issue) return null;
  return <div className="ae-error" id={"automation-error-" + field}>
    <CircleAlert size={14} aria-hidden /><span>{editor.label(issue)}</span>
  </div>;
}

export function Line({ text, optional, children, field }: {
  text: string; optional?: string; children: ReactNode; field?: string;
}) {
  return <div className="ae-row">
    {field
      ? <label className="ae-label" htmlFor={"automation-field-" + field}>{text}</label>
      : <div className="ae-label">{text}{optional && <small>{optional}</small>}</div>}
    <div className="ae-value">{children}</div>
  </div>;
}

export function Notice({ children, tone = "info" }: {
  children: ReactNode; tone?: "info" | "done" | "warning" | "error";
}) {
  const Icon = { info: Info, done: CircleCheck, warning: TriangleAlert, error: CircleAlert }[tone];
  return <div className={"ae-notice ae-" + tone} role={tone === "error" ? "alert" : tone === "done" ? "status" : "note"}>
    <Icon size={16} aria-hidden /><div>{children}</div>
  </div>;
}

export function Numeric({ editor, field, disabled }: {
  editor: Editor; field: "interval" | "limit"; disabled?: boolean;
}) {
  return <input type="text" inputMode="numeric" autoComplete="off" id={"automation-field-" + field}
    className="ae-field ae-number" aria-label={editor.label(field)} {...marker(field, editor.errors[field])}
    value={editor.draft[field]} disabled={disabled} onChange={e => editor.change({ [field]: e.target.value })} />;
}

export function TextField({ editor, field, hint, rows = 2, value, onChange }: {
  editor: Editor; field: string; hint: string; rows?: number; value: string; onChange: (text: string) => void;
}) {
  return <textarea rows={rows} className="ae-field" value={value} placeholder={editor.label(hint)}
    aria-label={editor.label(hint)} id={"automation-field-" + field} {...marker(field, editor.errors[field])}
    onChange={e => onChange(e.target.value)} />;
}
