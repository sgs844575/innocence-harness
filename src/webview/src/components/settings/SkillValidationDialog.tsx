import { CircleCheck, CircleHelp, CircleMinus, CirclePause, CircleX, Info, TriangleAlert, WandSparkles, X } from "lucide-react";
import * as Dialog from "@radix-ui/react-dialog";
import type { SkillValidationRow } from "../../../../shared/skillSettingsIpc";
import { diagnosticReason, invocationLabel, skillFieldRows, skillResolution, skillSourceKey, skillStatus, type ValidationLabel } from "./skillsValidationView";

const TOOL_ICONS = { available: CircleCheck, missing: CircleMinus, unverified: CircleHelp } as const;
const TOOL_TONES = { available: "text-(--color-tool-ok)", missing: "text-(--color-tool-warn)", unverified: "text-(--color-muted)" } as const;
const STATUS_ICONS = { active: CircleCheck, shadowed: CircleMinus, disabled: CirclePause, blocked: CircleX, unimported: CircleHelp } as const;
const STATUS_TONES = {
  active: "text-(--color-tool-ok)", shadowed: "text-(--color-tool-warn)", disabled: "text-(--color-muted)",
  blocked: "text-(--color-tool-err)", unimported: "text-(--color-muted)",
} as const;
const DIAGNOSTIC_ICONS = { error: CircleX, advice: TriangleAlert } as const;
const DIAGNOSTIC_TONES = { error: "text-(--color-tool-err)", advice: "text-(--color-tool-warn)" } as const;

function Fact({ label, value, mono = false }: { label: string; value: string; mono?: boolean }): React.JSX.Element {
  return <div className="grid grid-cols-[104px_minmax(0,1fr)] items-start gap-3"><dt className="text-(--color-muted)">{label}</dt><dd className={`min-w-0 wrap-anywhere ${mono ? "font-mono text-[13px]" : ""}`}>{value}</dd></div>;
}
function Heading({ children }: { children: React.ReactNode }): React.JSX.Element {
  return <h3 className="mb-2 mt-5 text-(--color-foreground-strong)">{children}</h3>;
}

export function SkillValidationDialog({ row, winner, label, onClose, onViewActive, onSeePlugin, workspaceName, returnFocus }: {
  row: SkillValidationRow; winner?: SkillValidationRow; label: ValidationLabel; returnFocus?: HTMLElement | null; workspaceName?: string;
  onClose(): void; onViewActive(): void; onSeePlugin?(): void;
}): React.JSX.Element {
  const status = skillStatus(row, label);
  const call = invocationLabel(row);
  const source = `${label(skillSourceKey(row.source))}${row.pluginId ? ` · ${row.pluginId}` : ""}`;
  const required = row.diagnostics.filter((item) => item.severity === "error");
  const advice = row.diagnostics.filter((item) => item.severity === "advice");
  const fields = skillFieldRows(row, label);
  const remainingDiagnostics = row.diagnostics.filter((item) => !fields.some((field) => item.code === `${field.field}-too-long`));
  const specialFields = row.source === "file" || row.source === "command";
  const StatusIcon = row.state === "active" && advice.length > 0 ? DIAGNOSTIC_ICONS.advice : STATUS_ICONS[row.state];
  const hasRequirements = row.compatibility !== undefined || row.allowedTools !== undefined;
  return <Dialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}><Dialog.Portal>
    <Dialog.Overlay className="fixed inset-0 z-50 bg-(--color-markdown-table-backdrop)" />
    <Dialog.Content data-testid="skill-validation-dialog" aria-busy="false" aria-describedby={undefined}
      className="modal-in fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[min(580px,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-(--radius-pop) border border-(--color-border) bg-(--color-popup) text-(--color-foreground) shadow-(--shadow-pop) outline-none"
      onOpenAutoFocus={(event) => { event.preventDefault(); const content = event.currentTarget as HTMLElement | null; content?.querySelector<HTMLButtonElement>("[data-validation-close]")?.focus(); }}
      onCloseAutoFocus={(event) => { event.preventDefault(); if (returnFocus?.isConnected) { returnFocus.focus({ preventScroll: true }); returnFocus.scrollIntoView?.({ block: "nearest", inline: "nearest" }); } }}>
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-(--color-hairline) px-4 py-3 sm:px-5">
        <Dialog.Title className="text-[16px] font-semibold text-(--color-foreground-strong)">{label("validation")}</Dialog.Title>
        <Dialog.Close data-validation-close="" type="button" aria-label={label("validation.close")} className="grid size-8 shrink-0 place-items-center rounded-md text-(--color-muted) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:opacity-45"><X size={16} strokeWidth={1.5} aria-hidden /></Dialog.Close>
      </header>
      <div role="region" aria-label={label("validation")} tabIndex={0} className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 text-[13px] sm:px-5">
        <div className="flex flex-wrap items-center gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-(--radius-pop) bg-(--color-selected)"><WandSparkles size={18} strokeWidth={1.5} className="text-(--color-muted)" aria-hidden /></span>
          <h2 className="min-w-0 flex-1 wrap-anywhere text-[16px] font-semibold text-(--color-foreground-strong)">{row.name}</h2>
          <span className={`inline-flex items-center gap-1 text-[12px] font-medium ${row.state === "active" && advice.length > 0 ? DIAGNOSTIC_TONES.advice : STATUS_TONES[row.state]}`}><StatusIcon size={15} strokeWidth={1.5} aria-hidden />{status.label}</span>
        </div>
        <dl className="mt-4 space-y-2">
          <Fact label={label("validation.source")} value={source} />
          <Fact label={label("validation.file")} value={row.file} mono />
          <Fact label={label("validation.environment")} value={targetLabel(row, label, workspaceName)} />
          {call && <Fact label={label("validation.call")} value={call} mono />}
        </dl>
        <div className="mt-3 flex items-start gap-2 rounded-(--radius-control-sm) bg-(--color-selected) p-3 text-(--color-muted)" role="status">
          <Info size={15} strokeWidth={1.5} className="mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0"><p className="wrap-anywhere">{skillResolution(row, winner, label)}</p>{winner && <p className="mt-1 wrap-anywhere"><strong className="font-medium">{label(skillSourceKey(winner.source))}</strong> · <code className="font-mono text-[13px]">{winner.file}</code></p>}</div>
        </div>
        <Heading>{label("validation.fields")}</Heading>
        <ul className="divide-y divide-(--color-hairline) overflow-hidden rounded-(--radius-control-sm) border border-(--color-border) bg-(--color-background)" aria-label={label("validation.fields")}>
          {(specialFields || fields.length === 0 && row.diagnostics.length === 0) && <li className="flex items-start gap-2 p-3"><CircleCheck size={15} strokeWidth={1.5} className="mt-0.5 shrink-0 text-(--color-tool-ok)" aria-hidden /><div><p className="font-mono text-[13px]">{specialFields ? label(skillSourceKey(row.source)) : "name · description"}</p>{fields.length === 0 && <p className="mt-0.5 text-(--color-muted)">{label(row.source === "file" ? "validation.fileHint" : row.source === "command" ? "validation.commandHint" : "validation.requiredPass")}</p>}</div></li>}
          {fields.map((field) => {
            const Icon = field.severity ? DIAGNOSTIC_ICONS[field.severity] : CircleCheck;
            const tone = field.severity ? DIAGNOSTIC_TONES[field.severity] : "text-(--color-tool-ok)";
            return <li key={field.field} className="flex items-start gap-2 p-3">
              <Icon size={15} strokeWidth={1.5} className={`mt-0.5 shrink-0 ${tone}`} aria-hidden />
              <div className="min-w-0"><p className="font-mono text-[13px] wrap-anywhere">{field.field} · {field.length.toLocaleString("en-US")} / {field.limit.toLocaleString("en-US")}</p><p className="mt-0.5 wrap-anywhere text-(--color-muted)">{field.reason}</p></div>
            </li>;
          })}
          {remainingDiagnostics.map((diagnostic, index) => {
            const Icon = DIAGNOSTIC_ICONS[diagnostic.severity];
            return <li key={`${diagnostic.code}:${index}`} className="flex items-start gap-2 p-3">
              <Icon size={15} strokeWidth={1.5} className={`mt-0.5 shrink-0 ${DIAGNOSTIC_TONES[diagnostic.severity]}`} aria-hidden />
              <div className="min-w-0"><p className="font-mono text-[13px] wrap-anywhere">{diagnostic.field}{diagnostic.length !== undefined && diagnostic.limit !== undefined ? ` · ${diagnostic.length.toLocaleString("en-US")} / ${diagnostic.limit.toLocaleString("en-US")}` : ""}</p><p className="mt-0.5 wrap-anywhere text-(--color-muted)">{diagnosticReason(diagnostic, label)}</p></div>
            </li>;
          })}
          {required.length > 0 && advice.length > 0 && <li className="flex items-start gap-2 bg-(--color-selected) p-3 text-(--color-muted)"><TriangleAlert size={15} strokeWidth={1.5} className="mt-0.5 shrink-0 text-(--color-tool-warn)" aria-hidden /><p>{label("validation.formatSeparate")}</p></li>}
        </ul>
        <Heading>{label("validation.requirements")}</Heading>
        {row.compatibility !== undefined && <dl className="mb-3"><Fact label="compatibility" value={row.compatibility} /></dl>}
        {row.allowedTools !== undefined && <><p className="mb-2 font-mono text-[13px]">allowed-tools</p><ul className="divide-y divide-(--color-hairline) overflow-hidden rounded-(--radius-control-sm) border border-(--color-border) bg-(--color-background)" aria-label="allowed-tools">
          {row.allowedTools.map((tool) => { const Icon = TOOL_ICONS[tool.availability]; return <li key={tool.name} className="flex items-start gap-3 p-3"><div className="min-w-0 flex-1"><code className="font-mono text-[13px] wrap-anywhere sm:whitespace-nowrap">{tool.name}</code><p className="mt-0.5 text-(--color-muted)">{label(`validation.${tool.availability === "available" ? "toolOK" : tool.availability}`)}</p></div><span className={`inline-flex shrink-0 items-center gap-1 text-[12px] ${TOOL_TONES[tool.availability]}`}><Icon size={15} strokeWidth={1.5} aria-hidden />{label(`validation.tool.${tool.availability}`)}</span></li>; })}
        </ul><p className="mt-3 text-[12px] text-(--color-muted)">{label("validation.toolsHint")}</p></>}
        {!hasRequirements && <p className="text-(--color-muted)">{label("validation.noOptional")}</p>}
      </div>
      <footer className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-(--color-border) px-4 py-3 sm:px-5">
        {row.shadowedBy && <button type="button" onClick={onViewActive} className="mr-auto rounded-md px-2 py-1 text-[13px] text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) focus-visible:outline-2 focus-visible:outline-(--color-accent)">{label("viewActive")}</button>}
        {row.pluginId && onSeePlugin && <button type="button" onClick={onSeePlugin} className="mr-auto rounded-md px-2 py-1 text-[13px] text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) focus-visible:outline-2 focus-visible:outline-(--color-accent)">{label("seePlugin")}</button>}
        <Dialog.Close type="button" className="rounded-md border border-(--color-border) px-3 py-1.5 text-[13px] text-(--color-foreground) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent)">{label("validation.close")}</Dialog.Close>
      </footer>
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>;
}

function targetLabel(row: SkillValidationRow, label: ValidationLabel, workspaceName?: string): string {
  if (row.source === "project") return workspaceName ? `${label("scopeProject")} · ${workspaceName}` : label("scopeProject");
  return label(row.source === "user" ? "scopeUser" : skillSourceKey(row.source));
}
