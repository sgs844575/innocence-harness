import { useEffect, useRef, useState } from "react";
import { CircleAlert, Folder, LoaderCircle, Monitor, MoreHorizontal, Plus, Puzzle, RefreshCw, Search } from "lucide-react";
import * as Dropdown from "@radix-ui/react-dropdown-menu";
import type { SkillSettingsApi, SkillValidationRow } from "../../../../shared/skillSettingsIpc";
import { Select } from "../ui/Select";
import { AvailableSkills } from "./AvailableSkills";
import { SkillImportDialog } from "./SkillsDialogs";
import { SkillValidationDialog } from "./SkillValidationDialog";
import { SkillValidationRowView } from "./SkillValidationRow";
import { isManagedSkill } from "./skillsValidationView";
import { NoMatchesCard } from "./PluginEmptyCards";

export type SettingsNavigationTarget = "skills" | "plugins";

export type SkillsApi = SkillSettingsApi & { listSkills?(root: string): Promise<{ name: string; description: string }[]>; subagentWorkspaces(): Promise<{ root: string; name: string }[]> };
export const skillButton = "rounded-lg border border-(--color-border) p-1.5 text-(--color-muted) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:opacity-45";
export function SkillsPanel({ api, t, onCreate, onNavigateSection }: { api?: SkillsApi; t: (key: string) => string; onCreate?: (target: string | null) => Promise<void>; onNavigateSection?: (section: SettingsNavigationTarget) => void }): React.JSX.Element {
  const [target, setTarget] = useState<string | null>(null);
  const [spaces, setSpaces] = useState<{ root: string; name: string }[]>([]);
  const [rows, setRows] = useState<SkillValidationRow[]>([]);
  const [query, setQuery] = useState("");
  const [tick, setTick] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadFailed, setLoadFailed] = useState(false);
  const [pluginTitles, setPluginTitles] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState<"import" | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const lock = useRef(false);
  const label = (key: string, values?: Record<string, string | number>) => {
    const text = t(key.startsWith("settings.") ? key : `settings.skills.${key}`);
    let filled = text;
    for (const [name, value] of Object.entries(values ?? {})) filled = filled.replaceAll(`{${name}}`, String(value));
    return filled;
  };
  const [returnFocus, setReturnFocus] = useState<HTMLElement | null>(null);
  useEffect(() => {
    let current = true;
    setRows([]); setLoading(true); setLoadFailed(false); setError(""); setSelected(null); setDeleting(null);
    if (!api) { setLoading(false); return; }
    void Promise.all([api.subagentWorkspaces(), api.skillSettingsValidate(target), api.skillSettingsPlugins?.(target).catch(() => []) ?? Promise.resolve([])]).then(([workspaces, report, groups]) => {
      if (current) {
        setSpaces(workspaces); setRows(report.rows);
        const titles: Record<string, string> = {};
        for (const group of groups) if (group.id) titles[group.id] = group.title;
        setPluginTitles(titles);
      }
    }).catch(() => { if (current) { setLoadFailed(true); setError(label("loadError")); } }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [api, target, tick]);
  const mutate = async (action: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError("");
    try { await action(); setTick((n) => n + 1); setDeleting(null); setSelected(null); }
    catch { setLoadFailed(false); setError(label("actionFailed")); }
    finally { lock.current = false; setBusy(false); }
  };
  const visible = rows.filter((s) => `${s.name} ${s.description} ${label(`source.${s.source}`)} ${s.file}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const installed = visible.filter((row) => isManagedSkill(row, target));
  const contributed = visible.filter((row) => row.source === "plugin");
  const provided = visible.filter((row) => !installed.includes(row) && !contributed.includes(row));
  const selectedRow = rows.find((row) => row.id === selected);
  const winner = selectedRow?.shadowedBy ? rows.find((row) => row.id === selectedRow.shadowedBy) : undefined;
  const showDetails = (id: string) => { setReturnFocus(document.activeElement instanceof HTMLElement ? document.activeElement : null); setSelected(id); };
  const pluginGroups = [...new Set(contributed.map((row) => row.pluginId))].map((id) => {
    const skills = contributed.filter((row) => row.pluginId === id);
    return { id: id ?? "", title: pluginTitles[id ?? ""] ?? id ?? "", skills };
  });
  const workspaceName = target ? spaces.find((space) => space.root === target)?.name : spaces[0]?.name;
  return <div className="mx-auto w-full max-w-[832px]" data-testid="skills-settings">
    <h1 className="mb-7 text-[28px] font-bold text-(--color-foreground-strong)">{t("settings.section.skills")}</h1>
    <div className="mb-7 flex flex-wrap items-center gap-3">
      <Select pill disabled={busy} ariaLabel={label("scope")} value={target ?? "__global__"} options={[{ value: "__global__", label: label("global"), icon: <Monitor size={15} /> }, ...spaces.map((s) => ({ value: s.root, label: s.name, icon: <Folder size={15} /> }))]} onChange={(value) => { setTarget(value === "__global__" ? null : value); setDeleting(null); }} />
      <span className="border-l border-(--color-border) pl-3">{t("settings.section.skills")} <span className="text-(--color-muted)">{loadFailed || loading ? "—" : rows.length}</span></span>
      <label className="ml-auto flex h-9 min-w-48 flex-1 basis-44 items-center gap-2 rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised) px-3 focus-within:border-(--color-accent) sm:flex-none sm:basis-auto lg:w-64"><Search size={15} className="shrink-0 text-(--color-muted)" /><input type="search" aria-label={label("search")} placeholder={label("search")} value={query} onChange={(e) => setQuery(e.target.value)} className="h-6 min-w-0 flex-1 bg-transparent text-(--color-foreground) outline-none placeholder:text-(--color-muted)" /></label>
    </div>
    <div className="mb-4 flex items-center justify-between"><h2>{label("installed")} <span className="text-(--color-muted)">{installed.length}</span></h2><div className="flex gap-2">
      <Dropdown.Root><Dropdown.Trigger disabled={!api || busy} aria-label={label("more")} className={skillButton}><MoreHorizontal size={15} /></Dropdown.Trigger><Dropdown.Portal><Dropdown.Content align="end" sideOffset={6} className="dropdown-in z-50 min-w-32 rounded-(--radius-pop) border border-(--color-border) bg-(--color-popup) p-1 shadow-(--shadow-pop)"><Dropdown.Item onSelect={() => setDialog("import")} className="rounded-lg px-3 py-2 outline-none data-highlighted:bg-(--color-hover)">{label("import")}</Dropdown.Item></Dropdown.Content></Dropdown.Portal></Dropdown.Root>
      <button disabled={!api || loading || busy} className={skillButton} aria-label={label("refresh")} onClick={() => setTick((n) => n + 1)}><RefreshCw size={15} /></button>
      <button disabled={!onCreate || !api || busy} onClick={() => void mutate(() => onCreate!(target))} className="flex items-center gap-1 rounded-lg bg-(--color-brand) px-3 py-1 text-(--color-inverse) disabled:opacity-45"><Plus size={15} />{label("create")}</button>
    </div>
    </div>
    {loadFailed ? <div role="alert" className="mb-4 flex min-h-[180px] flex-col items-center justify-center gap-3 rounded-(--radius-pop) border border-(--color-border) bg-(--color-panel) p-5 text-center text-(--color-muted)"><CircleAlert size={24} strokeWidth={1.3} className="text-(--color-tool-err)" aria-hidden /><strong className="text-(--color-foreground)">{label("loadError")}</strong><button type="button" onClick={() => setTick((n) => n + 1)} className="rounded-md border border-(--color-border) px-3 py-1.5 text-[13px] text-(--color-foreground) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent)">{label("retry")}</button></div> : loading ? <div role="status" className="mb-4 flex min-h-[180px] flex-col items-center justify-center gap-3 rounded-(--radius-pop) border border-(--color-border) bg-(--color-panel) p-5 text-(--color-muted)"><LoaderCircle size={24} strokeWidth={1.3} className="animate-spin motion-reduce:animate-none" aria-hidden /><strong className="text-(--color-foreground)">{label("reading")}</strong></div> : <>
    {error && <p role="alert" className="mb-4 text-(--color-tool-err)">{error}</p>}
    <ul aria-busy={busy} aria-label={label("installed")} className="@container divide-y divide-(--color-hairline) overflow-hidden rounded-(--radius-pop) bg-(--color-panel)">{installed.map((row) => <SkillValidationRowView key={row.id} row={row} target={target} label={label} busy={busy} actions={{
      deleting: deleting === row.id,
      onToggle: (enabled) => { if (row.managedId && isManagedSkill(row, target)) void mutate(() => api!.skillSettingsEnable(target, row.managedId!, enabled)); },
      onDelete: () => { if (isManagedSkill(row, target)) setDeleting(row.id); },
      onConfirmDelete: () => { if (row.managedId && isManagedSkill(row, target)) void mutate(() => api!.skillSettingsRemove(target, row.managedId!)); },
      onCancelDelete: () => setDeleting(null),
    }} onDetails={() => showDetails(row.id)} />)}</ul>
    {!visible.length && (query ? <NoMatchesCard label={label} onClear={() => setQuery("")} /> : <div role="status" className="flex min-h-[180px] flex-col items-center justify-center gap-3 rounded-(--radius-pop) border border-(--color-border) bg-(--color-panel) p-5 text-center text-(--color-muted)"><Search size={24} strokeWidth={1.3} aria-hidden /><strong className="text-(--color-foreground)">{label("emptyTitle")}</strong></div>)}
    {provided.length > 0 && <AvailableSkills key={`${target}:${query}:${tick}`} skills={provided} query={query} label={label} busy={busy} onDetails={(row) => showDetails(row.id)} />}
    </>}
    {pluginGroups.length > 0 && !loadFailed && <section className="mt-7" aria-label={label("pluginProvided")} data-testid="skills-plugin-groups">
      <h2 className="mb-4">{label("pluginProvided")} <span className="text-(--color-muted)">{contributed.length}</span></h2>
      {pluginGroups.map((group) => <div key={group.id} className="mb-4">
        {onNavigateSection ? <button type="button" onClick={() => onNavigateSection("plugins")} aria-label={`${label("seePlugin")} · ${group.title}`} className="mb-2 flex min-h-6 items-center gap-2 rounded text-[14px] font-medium text-(--color-foreground-strong) hover:text-(--color-accent) focus-visible:outline-2 focus-visible:outline-(--color-accent)"><Puzzle size={15} strokeWidth={1.5} aria-hidden />{group.title}<span className="text-[12px] text-(--color-faint)">{group.skills.length}</span></button> : <h3 className="mb-2 text-[12px] text-(--color-muted)">{group.title} <span className="text-(--color-faint)">{group.skills.length}</span></h3>}
        <AvailableSkills key={`${group.id}:${query}:${tick}`} skills={group.skills} query={query} label={label} busy={busy} onDetails={(row) => showDetails(row.id)} titleKey="pluginProvided" showHeading={false} />
      </div>)}
    </section>}
    <p className="mt-4 text-[12px] text-(--color-muted)">{label("hint")}</p>
    {dialog === "import" && api && <SkillImportDialog api={api} target={target} spaces={spaces} label={label} onClose={() => { setDialog(null); setTick((n) => n + 1); }} />}
    {selectedRow && <SkillValidationDialog key={selectedRow.id} row={selectedRow} winner={winner} label={label} workspaceName={workspaceName} onClose={() => setSelected(null)} onViewActive={() => { if (winner) setSelected(winner.id); }} onSeePlugin={selectedRow.pluginId && onNavigateSection ? () => onNavigateSection("plugins") : undefined} returnFocus={returnFocus} />}
  </div>;
}
