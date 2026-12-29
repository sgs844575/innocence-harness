import { FileClock, MessagesSquare, RefreshCw, Repeat } from "lucide-react";
import type { AutomationDefinition } from "../../../../../shared/automationIpc";
import { Select } from "../../ui/Select";
import { chatIssue, duration, legacy, manual, units, type Draft, type Unit } from "./automationDraft";
import { FieldError, Line, marker, Notice, Numeric } from "./EditorControls";
import { formatTime, triggerLabel, type Label } from "./editorText";
import type { Editor } from "./useAutomationEditor";

export function loopPace(loop: NonNullable<AutomationDefinition["loop"]>, label: Label): string {
  const fallback = (value: number | undefined, initial: number) =>
    value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : initial;
  const minMs = fallback(loop.pacing?.minMs, 60_000);
  const maxMs = fallback(loop.pacing?.maxMs, 1_800_000);
  return [Math.min(minMs, maxMs), Math.max(minMs, maxMs)].map(ms => formatTime(ms, label)).join(" – ");
}

function TriggerField({ editor }: { editor: Editor }) {
  const { label, draft: d, live, change, busy } = editor;
  const old = live?.candidate.trigger;
  const original = legacy(old);
  if (live?.loop) return <div className="ae-static"><Repeat size={16} aria-hidden />{triggerLabel(live.candidate.trigger, label)}</div>;
  return <>
    {original && old && <div className="ae-static">
      <FileClock size={16} aria-hidden />
      <span>{label(original === "expression" ? "legacyExpression" : "legacyPrecise")} · <code>{
        original === "expression" ? old.expression : label("milliseconds", { n: duration(old)!.toLocaleString("en-US") })
      }</code></span>
      <button type="button" className="ae-button ae-secondary" onClick={() => change({ keep: !d.keep })}>
        {label(d.keep ? "setInterval" : "keepOriginal")}
      </button>
    </div>}
    {d.keep ? <small>{label(original === "expression" ? "legacyNoTime" : "legacyExact")}</small> : <>
      <div className="ae-flex">
        <div role="group" aria-label={label("trigger")} className="ae-segments">
          {(["manual", "schedule", "idle"] as const).map(trigger =>
            <button type="button" className="ae-button" aria-pressed={d.trigger === trigger}
              key={trigger} onClick={() => change({ trigger })}>{label(trigger)}</button>)}
        </div>
        {d.trigger !== "manual" && <div className="ae-flex ae-time">
          <span>{label(d.trigger === "schedule" ? "every" : "idleFor")}</span>
          <Numeric field="interval" editor={editor} />
          <div className="ae-select" {...marker("unit")}>
            <Select fullWidth keyboardNavigation ariaLabel={label("unit")} value={d.unit} disabled={!!busy}
              options={units.map(unit => ({ value: unit, label: label(unit), title: label(unit) }))}
              onChange={unit => change({ unit: unit as Unit })} />
          </div>
        </div>}
      </div>
      <small>{label(d.trigger + "Hint")}</small>
      <FieldError editor={editor} field="interval" />
    </>}
  </>;
}

function VerifiedDestination({ editor }: { editor: Editor }) {
  const { t, label, verification: { phase, destination } } = editor;
  if (phase === "checking") return <small role="status" tabIndex={-1} {...marker("verify")}>
    {t("automation.list.checkingDestination")}
  </small>;
  if (phase === "failed") return <div className="ae-retry">
    <Notice tone="error">{t("automation.list.destinationFailure")}</Notice>
    <button type="button" className="ae-button" onClick={editor.retryVerification} {...marker("verify")}>
      <RefreshCw size={15} aria-hidden />{label("retry")}
    </button>
  </div>;
  if (!destination) return null;
  return <div className="ae-verified" data-testid="automation-editor-destination">
    <small>{t("automation.list.workspace")} · <code>{destination.workspaceRoot}</code></small>
    {destination.taskId && <small>{t("automation.list.taskRoute")} · <code>{destination.taskId}</code> / <code>{destination.routeId}</code></small>}
  </div>;
}

function TargetField({ editor }: { editor: Editor }) {
  const { label, draft: d, live, change, busy, sessions, errors } = editor;
  const available = sessions.targets.filter(chat => !(live?.targetUnavailable && live.targetSessionId === chat.value));
  const issue = chatIssue(d, live, sessions);
  const selected = !issue && available.find(chat => chat.value === d.chat);
  const canChoose = manual(d, live);
  const locations = [
    { value: "session", label: label("existing") },
    { value: "independent", label: label("newIndependent") },
    ...(canChoose || d.target === "choose" ? [{ value: "choose", label: label("perRun") }] : []),
  ];
  const choose = { value: "", label: label("choose"), title: label("choose") };
  const failed = sessions.phase === "failed";
  const picker = d.target === "session" && sessions.phase === "ready" && available.length > 0;
  const targetError = errors.target || (!picker && errors.chat);
  if (live?.loop) return <>
    <div className="ae-static" tabIndex={-1} {...marker("target", errors.target)}
      aria-describedby={errors.chat ? "automation-error-chat" : errors.target ? "automation-error-target" : undefined}>
      <MessagesSquare size={16} aria-hidden />{d.target === "choose" ? label("perRun") : selected ? selected.label : label("unavailable")}
    </div>
    <VerifiedDestination editor={editor} />
    <FieldError editor={editor} field="target" />
    <FieldError editor={editor} field="chat" />
  </>;

  return <>
    <div className="ae-target">
      <div className="ae-select" role="group" aria-label={label("where")} {...marker("target", targetError || undefined)}
        aria-describedby={errors.target ? "automation-error-target" : !picker && errors.chat ? "automation-error-chat" : undefined}>
        <Select fullWidth keyboardNavigation disabled={!!busy} value={d.target} ariaLabel={label("where")}
          options={locations.map(option => ({ ...option, title: option.label }))}
          onChange={target => change({ target: target as Draft["target"] })} />
      </div>
      {picker &&
        <div className="ae-select" role="group" aria-label={label("target")} {...marker("chat", errors.chat)}>
          <Select fullWidth keyboardNavigation disabled={!!busy} value={selected ? d.chat : ""} ariaLabel={label("target")}
            options={[choose, ...available]} onChange={chat => change({ chat, selected: available.find(c => c.value === chat) })} />
        </div>}
    </div>
    {d.target === "choose" && !errors.target &&
      <small className={canChoose ? "" : "ae-warning"}>{label(canChoose ? "eachHint" : "requiredTarget")}</small>}
    {d.target === "independent" && <small>{label("independentHint")}</small>}
    {d.target === "session" && <>
      {failed && <div className="ae-retry" {...marker("chat")} id="automation-error-chat"><Notice tone="error">{label("sessionsFailed")}</Notice>
        <button type="button" className="ae-button" onClick={sessions.retry}><RefreshCw size={15} aria-hidden />{label("retry")}</button>
      </div>}
      {sessions.phase === "loading" && <small role="status" id="automation-error-chat">{label("checking")}</small>}
      {sessions.phase === "ready" && <>
        {available.length === 0 && <small className="ae-warning">{label("emptyChats")}</small>}
        {issue && issue !== "needTarget" && !errors.chat && <small className="ae-warning">{label(issue)}</small>}
        {selected && editor.verification.phase === "ready" && !editor.verification.destination && <small>{selected.title}</small>}
        <VerifiedDestination editor={editor} />
      </>}
    </>}
    {(d.target === "independent" || live?.independent) && <small>{label("independentKeep")}</small>}
    <FieldError editor={editor} field="target" />
    {!failed && sessions.phase === "ready" && <FieldError editor={editor} field="chat" />}
  </>;
}

export function EditorFields({ editor }: { editor: Editor }) {
  const { live, draft: d, label, change, errors } = editor;
  const used = live?.runCount ?? 0;
  return <>
    {live?.loop && <>
      <Notice>{label("loopHint")}</Notice>
      <Line text={label("loop")}><code>{live.loop.loopFile}</code></Line>
      {live.loop.pacing && <Line text={label("pace")}><code>{loopPace(live.loop, label)}</code></Line>}
    </>}
    <Line text={label("name")} field="name">
      <input className="ae-field" id="automation-field-name" autoComplete="off" placeholder={label("nameHint")}
        {...marker("name", errors.name)} value={d.name} onChange={e => change({ name: e.target.value })} />
      <FieldError editor={editor} field="name" />
    </Line>
    <Line text={label("trigger")}><TriggerField editor={editor} /></Line>
    <Line text={label("target")}><TargetField editor={editor} /></Line>
    <Line text={label("limit")} field="limit">
      <div className="ae-flex">
        <Numeric field="limit" editor={editor} disabled={d.unlimited} />
        <span>{label("times")}</span>
        <label className="ae-check"><input type="checkbox" checked={d.unlimited}
          onChange={e => change({ unlimited: e.target.checked })} />{label("unlimited")}</label>
      </div>
      <small>{label("usageHint", { used })}</small>
      {used > 0 && !d.unlimited && Number(d.limit) > 0 && used >= Number(d.limit) &&
        <small className="ae-warning">{label("savedLimit")}</small>}
      <FieldError editor={editor} field="limit" />
    </Line>
  </>;
}
