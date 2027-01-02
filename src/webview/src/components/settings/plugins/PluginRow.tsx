import { useState } from "react";
import { ChevronDown, Puzzle } from "lucide-react";
import type { PluginInventoryEntry } from "../../../../../shared/ipc";
import type { InstalledPlugin, RepositorySource } from "../../../../../shared/pluginCatalogIpc";
import { Switch } from "../../ui/Switch";
import { actionClass, type Translate } from "./styles";
import { pluginPresentation } from "./pluginPresentation";
import { PluginPreviewSummary } from "./PluginPreviewSummary";

export function PluginRow({ entry, installed, t, busy, onToggle, onUpdate, onRemove, onViewSkills }: {
  entry: PluginInventoryEntry; installed?: InstalledPlugin; t: Translate; busy: boolean; onViewSkills?: () => void;
  onToggle(enabled: boolean): void; onUpdate(source: RepositorySource): void; onRemove(): void;
}): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const label = (key: string) => t(`settings.plugins.${key}`);
  const { title, description } = pluginPresentation(entry, installed, t);
  return <li>
    <div className="flex items-center gap-3 px-3 py-4 sm:px-4">
      <Puzzle size={20} strokeWidth={1.4} className="shrink-0 text-(--color-muted)" aria-hidden />
      <button aria-expanded={open} className="min-w-0 flex-1 rounded-md text-left focus-visible:outline-2 focus-visible:outline-(--color-accent)" onClick={() => setOpen(!open)}>
        <div className="flex flex-wrap items-center gap-2"><span className="font-medium text-(--color-foreground-strong)">{title}</span><span className="text-[12px] text-(--color-faint)">{installed?.version}</span>{entry.core && <span className="rounded border border-(--color-border) px-1 text-[12px] text-(--color-muted)">{label("required")}</span>}</div>
        <p className="mt-1 line-clamp-2 text-[12px] text-(--color-muted)">{description}</p>
      </button>
      <span className="inline text-[12px] text-(--color-muted) @max-[530px]:hidden">{label(`state.${entry.state}`)}</span>
      <Switch tone="neutral" checked={entry.state === "active"} disabled={busy || !entry.toggleable || entry.via === "project"} label={`${label("enabled")} ${title}`} onChange={onToggle} />
      <button className="rounded p-1 text-(--color-muted) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:opacity-45" disabled={busy} aria-label={`${label("details")} ${title}`} aria-expanded={open} onClick={() => setOpen(!open)}><ChevronDown size={15} className={`transition-transform duration-(--duration-fast) ease-(--ease-smooth-out) motion-reduce:transition-none ${open ? "rotate-180" : ""}`} /></button>
    </div>
    {open && <div className="space-y-3 border-t border-(--color-hairline) px-3 py-4 text-[12px] sm:px-4">
      {entry.via === "project" && <p className="text-(--color-tool-warn)">{label("projectOverride")}</p>}
      {installed ? <>
        <div className="flex flex-wrap items-center gap-2"><button className={actionClass} disabled={busy} onClick={() => onUpdate(installed.source)}>{label("checkUpdate")}</button>{onViewSkills && <button className={actionClass} disabled={busy} onClick={onViewSkills}>{label("viewSkills")}</button>}<button className={`${actionClass} ml-auto border-(--color-tool-err) text-(--color-tool-err)`} disabled={busy} onClick={onRemove}>{label("uninstall")}</button></div>
        <PluginPreviewSummary preview={{ ...installed, replacing: false }} t={t} includeScope={false} includeHeader={false} />
        <div className="rounded-(--radius-control-sm) bg-(--color-selected) p-3 text-[13px] text-(--color-muted)"><strong className="font-medium text-(--color-foreground-strong)">{label(entry.state === "active" ? "active" : "off")}</strong><p className="mt-0.5">{label(entry.state === "active" ? "applyNew" : "deactivatedPluginHint")}</p></div>
      </> : <p className="text-(--color-muted)">{label("unmanaged")}</p>}
    </div>}
  </li>;
}
