import { CircleAlert } from "lucide-react";
import { useId, useLayoutEffect, useRef } from "react";
import type { BudgetFieldsProps } from "../contracts";
import { Switch } from "../../ui/Switch";
import { labels } from "./budgetForm";
import "./budgetFields.css";

export function BudgetFields({ t, draft, errors, onChange, disabled, compact }: BudgetFieldsProps) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const focus = useRef<string>("");
  const label = labels(t);
  useLayoutEffect(() => {
    if (!focus.current) return;
    root.current?.querySelector<HTMLInputElement>('[data-budget-field="' + focus.current + '"]')?.focus();
    focus.current = "";
  });
  return <div ref={root} className="budget-fields">
    {(["warnAt", "stopAt"] as const).map(field => {
      const warning = field === "warnAt";
      const key = warning ? "warnEnabled" : "stopEnabled";
      const enabled = draft[key];
      const issue = errors[field];
      const input = id + field;
      const caption = label(warning ? "warnLabel" : "limitLabel");
      return <div className="budget-threshold" key={field}>
        <div data-testid={"budget-" + key}>
          <Switch label={label(warning ? "enableWarn" : "enableStop")} disabled={disabled} checked={enabled}
            onChange={next => { if (next) focus.current = field; onChange({ ...draft, [key]: next }); }} />
        </div>
        <div><label htmlFor={input}>{caption}</label>
          {!compact && <p>{label(warning ? "warnHint" : "stopHint")}</p>}
        </div>
        <input id={input} type="text" inputMode="decimal" autoComplete="off" aria-label={caption}
          data-budget-field={field} disabled={disabled || !enabled} value={enabled ? draft[field] : ""}
          placeholder={label(enabled ? warning ? "warnExample" : "stopExample" : "notSet")}
          onChange={e => onChange({ ...draft, [field]: e.target.value })}
          aria-invalid={!!issue} aria-describedby={issue ? input + "-error" : undefined} />
        {issue && <div role="alert" className="budget-field-error" id={input + "-error"}>
          <CircleAlert size={14} strokeWidth={1.5} aria-hidden />{t(issue)}
        </div>}
      </div>;
    })}
  </div>;
}
