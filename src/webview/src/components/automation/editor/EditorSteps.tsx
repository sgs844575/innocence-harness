import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { Select } from "../../ui/Select";
import type { Action } from "./automationDraft";
import { actionNames, hints } from "./editorText";
import { FieldError, Line, marker, TextField } from "./EditorControls";
import type { Editor } from "./useAutomationEditor";

export function EditorSteps({ editor }: { editor: Editor }) {
  const { label, change, draft, live, busy } = editor;
  const { actions, constraints } = draft;
  const readOnly = !!live?.loop || !!busy;
  const choices = Object.entries(actionNames).map(([value, key]) => ({ value, label: label(key), title: label(key) }));

  function replace(index: number, patch: Partial<Action>) {
    change({ actions: actions.map((a, i) => i === index ? { ...a, ...patch } : a) });
  }
  function move(index: number, shift: number) {
    const next = actions.slice();
    const other = index + shift;
    [next[index], next[other]] = [next[other]!, next[index]!];
    change({ actions: next }, "action-" + other);
  }
  function remove(index: number) {
    const next = actions.filter((_, i) => i !== index);
    change({ actions: next }, "action-" + Math.min(next.length - 1, index));
  }
  function removeConstraint(index: number) {
    const next = constraints.filter((_, i) => i !== index);
    change({ constraints: next }, next.length ? "rule-" + Math.min(next.length - 1, index) : "addRule");
  }

  return <fieldset className="ae-steps" disabled={readOnly}>
    <Line text={label("actions")}>
      {actions.map((a, i) => {
        const field = "action-" + i;
        const suffix = " " + (i + 1);
        return <div className="ae-action" key={i}>
          <div className="ae-select" {...marker("kind-" + i)}>
            <Select ariaLabel={label("actionType") + suffix} fullWidth keyboardNavigation
              options={choices} value={a.kind} disabled={readOnly}
              onChange={kind => replace(i, { kind: kind as Action["kind"] })} />
          </div>
          <TextField editor={editor} field={field} hint={hints[a.kind]} value={a.command} onChange={command => replace(i, { command })} />
          <div className="ae-compact">
            <button type="button" className="ae-button ae-icon" disabled={!i} onClick={() => move(i, -1)}
              aria-label={label("moveUp") + suffix} title={label("moveUp") + suffix}><ArrowUp size={16} aria-hidden /></button>
            <button type="button" className="ae-button ae-icon" disabled={i === actions.length - 1} onClick={() => move(i, 1)}
              aria-label={label("moveDown") + suffix} title={label("moveDown") + suffix}><ArrowDown size={16} aria-hidden /></button>
            <button type="button" className="ae-button ae-icon ae-delete" disabled={actions.length === 1} onClick={() => remove(i)}
              aria-label={label("remove") + suffix} title={label("remove") + suffix}><Trash2 size={16} aria-hidden /></button>
          </div>
          <FieldError editor={editor} field={field} />
        </div>;
      })}
      <button type="button" className="ae-button ae-flat"
        onClick={() => change({ actions: [...actions, { kind: "run-command", command: "" }] }, "action-" + actions.length)}>
        <Plus size={15} aria-hidden />{label("addAction")}
      </button>
    </Line>
    <Line text={label("constraints")} optional={label("optional")}>
      {constraints.map((rule, i) => {
        const field = "rule-" + i;
        const remove = label("removeRule") + " " + (i + 1);
        return <div className="ae-rule" key={i}>
          <TextField editor={editor} field={field} hint="ruleHint" rows={1} value={rule}
            onChange={text => change({ constraints: constraints.map((c, n) => i === n ? text : c) })} />
          <button type="button" className="ae-button ae-icon ae-delete" aria-label={remove}
            title={remove} onClick={() => removeConstraint(i)}><Trash2 size={16} aria-hidden /></button>
          <FieldError editor={editor} field={field} />
        </div>;
      })}
      <button type="button" className="ae-button ae-flat" {...marker("addRule")}
        onClick={() => change({ constraints: [...constraints, ""] }, "rule-" + constraints.length)}>
        <Plus size={15} aria-hidden />{label("addRule")}
      </button>
    </Line>
    <Line text={label("summary")} field="summary">
      <TextField editor={editor} field="summary" hint="summaryHint" value={draft.summary} onChange={summary => change({ summary })} />
      <FieldError editor={editor} field="summary" />
    </Line>
  </fieldset>;
}
