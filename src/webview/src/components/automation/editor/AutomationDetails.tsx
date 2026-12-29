import { Bell, FileSearch, NotebookPen } from "lucide-react";
import type { StoredAutomationCandidate } from "../../../../../shared/automationIpc";
import type { AutomationTranslate } from "../contracts";
import { actionNames, labels, triggerLabel } from "./editorText";
import "./automationDetails.css";

const icons = { "run-command": NotebookPen, review: FileSearch, notify: Bell };

/** 草案预览、核对版本和试运行共用同一份规则说明。 */
export function AutomationDetails({ t, candidate, fields = [] }: {
  t: AutomationTranslate;
  candidate: StoredAutomationCandidate;
  fields?: [string, string][];
}): React.JSX.Element {
  const label = labels(t);
  return <div className="automation-details">
    <dl>
      {fields.map(([key, value]) => <div key={key}>
        <dt>{key.startsWith("automation.") ? t(key) : label(key)}</dt>
        <dd>{key.startsWith("automation.") ? <code>{value}</code> : value}</dd>
      </div>)}
      <div><dt>{label("trigger")}</dt><dd>{triggerLabel(candidate.trigger, label)}</dd></div>
      <div><dt>{label("summary")}</dt><dd>{candidate.reviewSummary}</dd></div>
    </dl>
    <h3>{label("actions")}</h3>
    <ol>
      {candidate.actions.map(({ kind, command }, i) => {
        const Icon = icons[kind];
        return <li key={i}>
          <span><Icon size={15} strokeWidth={1.5} aria-hidden />{label(actionNames[kind])}</span>
          <p>{command}</p>
        </li>;
      })}
    </ol>
    <h3>{label("constraints")}</h3>
    {candidate.constraints.length
      ? <ul>{candidate.constraints.map((text, i) => <li key={i}>{text}</li>)}</ul>
      : <small>{label("allRules")}</small>}
  </div>;
}
