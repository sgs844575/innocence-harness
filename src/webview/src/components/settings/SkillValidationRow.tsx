import { CircleCheck, CircleDashed, CircleMinus, CirclePause, CircleX, Folder, Monitor, Trash2, WandSparkles } from "lucide-react";
import type { SkillValidationRow } from "../../../../shared/skillSettingsIpc";
import { Switch } from "../ui/Switch";
import { isManagedSkill, skillSourceKey, skillStatus } from "./skillsValidationView";

const STATE_ICONS = { active: CircleCheck, shadowed: CircleMinus, blocked: CircleX, disabled: CirclePause, unimported: CircleDashed } as const;
const SOURCE_ICONS = { project: Folder, user: Monitor } as const;
const TONES = {
  active: "text-(--color-tool-ok)", shadowed: "text-(--color-tool-warn)", blocked: "text-(--color-tool-err)",
  disabled: "text-(--color-muted)", unimported: "text-(--color-muted)",
} as const;

export interface SkillValidationActions {
  deleting: boolean;
  onToggle(enabled: boolean): void;
  onDelete(): void;
  onConfirmDelete(): void;
  onCancelDelete(): void;
}

export function SkillValidationRowView({ row, target, label, busy, actions, onDetails }: {
  row: SkillValidationRow; target: string | null; label: (key: string) => string; busy: boolean; actions?: SkillValidationActions;
  onDetails(): void;
}): React.JSX.Element {
  const state = skillStatus(row, label);
  const SourceIcon = SOURCE_ICONS[row.source as keyof typeof SOURCE_ICONS] ?? WandSparkles;
  const StatusIcon = STATE_ICONS[row.state];
  const advice = row.diagnostics.some((item) => item.severity === "advice");
  const identifier = `${label("validation")} · ${row.name} · ${label(skillSourceKey(row.source))} · ${state.label}`;
  const editable = !!actions && isManagedSkill(row, target);
  return <li className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-3 sm:px-4" data-testid="skill-validation-row" data-skill-id={row.id} data-state={row.state}>
    <button type="button" onClick={onDetails} aria-label={identifier}
      className="group grid min-w-0 flex-1 grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-1 rounded-md text-left focus-visible:outline-2 focus-visible:outline-(--color-accent) @max-[680px]:grid-cols-[auto_minmax(0,1fr)_auto] @max-[680px]:[&>.row-icon]:row-span-2 @max-[680px]:[&>.row-record]:col-start-2 @max-[680px]:[&>.row-record]:col-end-3 @max-[680px]:[&>.row-status]:col-start-2 @max-[680px]:[&>.row-details]:col-start-3 @max-[680px]:[&>.row-details]:justify-self-end @max-[530px]:grid-cols-[minmax(0,1fr)_auto] @max-[530px]:[&>.row-icon]:hidden @max-[530px]:[&>.row-record]:col-start-1 @max-[530px]:[&>.row-record]:col-end-[-1] @max-[530px]:[&>.row-record]:row-start-1 @max-[530px]:[&>.row-status]:col-start-1 @max-[530px]:[&>.row-status]:row-start-2 @max-[530px]:[&>.row-details]:col-start-2 @max-[530px]:[&>.row-details]:row-start-2 @max-[420px]:gap-x-0">
      <span className="row-icon grid size-9 shrink-0 place-items-center rounded-(--radius-pop) bg-(--color-background)"><SourceIcon size={18} strokeWidth={1.4} className="text-(--color-muted)" aria-hidden /></span>
      <span className="row-record flex min-w-0 flex-col gap-0.5 overflow-hidden">
        <span className="flex min-w-0 items-center gap-2 leading-[1.5]"><span className="truncate font-medium text-(--color-foreground-strong)" title={row.name}>{row.name}</span>{advice && <span className="shrink-0 text-[12px] leading-[1.4] text-(--color-tool-warn)">{label("advice")}</span>}</span>
        <span className="flex min-w-0 items-center gap-1 text-[12px] leading-[1.4] text-(--color-muted)" title={`${label(skillSourceKey(row.source))} · ${row.description}`}><WandSparkles size={12} strokeWidth={1.5} className="shrink-0" aria-hidden /><span className="truncate">{label(skillSourceKey(row.source))} · {row.description}</span></span>
      </span>
      <span className={`row-status inline-flex shrink-0 items-center gap-1 whitespace-nowrap pl-4 text-[12px] font-medium @max-[680px]:pl-0 ${TONES[row.state]}`}><StatusIcon size={15} strokeWidth={1.5} aria-hidden />{state.label}</span>
      <span className="row-details inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[12px] text-(--color-muted) transition-colors duration-(--duration-quick) group-hover:text-(--color-foreground) group-focus-visible:text-(--color-foreground) motion-reduce:transition-none">{label("validation")}<span aria-hidden>›</span></span>
    </button>
    {editable && actions && <div className="flex h-7 shrink-0 items-center gap-1">
      {actions.deleting ? <>
        <button type="button" disabled={busy} onClick={actions.onConfirmDelete} className="h-7 rounded border border-(--color-border) px-2 text-[12px] text-(--color-tool-err) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:opacity-45">{label("confirm")}</button>
        <button type="button" disabled={busy} onClick={actions.onCancelDelete} className="h-7 rounded border border-(--color-border) px-2 text-[12px] text-(--color-muted) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:opacity-45">{label("cancel")}</button>
      </> : <>
        {row.loadable && <span data-skill-switch-hitarea="" className="inline-flex h-7 w-9 items-center justify-center [&>button]:relative [&>button]:h-7 [&>button]:w-9 [&>button]:overflow-hidden [&>button]:bg-transparent [&>button]:before:absolute [&>button]:before:inset-x-0 [&>button]:before:top-1 [&>button]:before:block [&>button]:before:h-5 [&>button]:before:rounded-full [&>button]:before:bg-(--color-border) [&>button[aria-checked=true]]:before:bg-(--color-brand) [&>button[aria-checked=true]>span]:translate-x-[1rem] [&>button[aria-checked=false]>span]:translate-x-0"><Switch tone="neutral" checked={row.enabled} disabled={busy} label={`${label(row.enabled ? "disable" : "enabled")} ${row.name}`} onChange={actions.onToggle} /></span>}
        <button type="button" disabled={busy} onClick={actions.onDelete} aria-label={`${label("delete")} ${row.name}`} className="grid size-7 place-items-center rounded text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-tool-err) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:opacity-45"><Trash2 size={14} strokeWidth={1.5} aria-hidden /></button>
      </>}
    </div>}
  </li>;
}
