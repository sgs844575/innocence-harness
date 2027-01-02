import { useLayoutEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ArrowLeft, CircleAlert, Download, LoaderCircle, RefreshCw, X } from "lucide-react";
import { PluginCatalogErrorReasons, type InstallPreview, type InstalledPlugin, type PluginCatalogApi, type RepositorySource } from "../../../../../shared/pluginCatalogIpc";
import { actionClass, fieldClass, primaryClass, type Translate } from "./styles";
import { PluginPreviewSummary, pluginPreviewBlockKey } from "./PluginPreviewSummary";

type PreviewIssue = keyof typeof PluginCatalogErrorReasons | "unknown";
function issueOf(cause: unknown): PreviewIssue {
  const message = cause instanceof Error ? cause.message : String(cause);
  for (const [key, value] of Object.entries(PluginCatalogErrorReasons)) if (message.includes(value)) return key as PreviewIssue;
  return "unknown";
}
function copyFor(issue: PreviewIssue, label: (key: string) => string, installed?: Pick<InstalledPlugin, "version">): string {
  if (issue === "previewExpired") return label("moved");
  if (issue === "rootChanged" || issue === "unmanagedTarget") return label("reFetch");
  if (issue === "updatePreserved") return installed ? label("updateFailed").replace("{version}", installed.version) : label("actionFailed");
  if (issue === "updateNeedsRecovery") return label("updateNeedsRecovery");
  if (issue === "notManaged") return label("unmanaged");
  return label("downloadFailed");
}

export type InstallDialogResult = { kind: "install" | "update"; title: string; version: string } | { kind: "market" };
export interface InstalledTarget {
  id: string;
  commit: string;
  version: string;
}
export interface InstallTarget {
  existing(preview: InstallPreview): InstalledTarget | undefined;
  enabled(installed: InstalledTarget): boolean | undefined;
}
export function InstallDialog({ api, t, market, source, installed, installedEnabled = installed ? true : undefined, target, entry = "form", onClose, onChanged }: {
  api: PluginCatalogApi; t: Translate; market: boolean; source?: RepositorySource; installed?: InstalledPlugin; installedEnabled?: boolean; target?: InstallTarget; entry?: "form" | "installed";
  onClose(): void; onChanged(result: InstallDialogResult): void;
}): React.JSX.Element {
  const label = (key: string) => t(`settings.plugins.${key}`);
  const [draft, setDraft] = useState<RepositorySource>(source ?? { url: "", ref: "", path: "" });
  const [preview, setPreview] = useState<InstallPreview | null>(null);
  const [existing, setExisting] = useState<InstalledTarget | undefined>(() => installed);
  const [existingEnabled, setExistingEnabled] = useState<boolean | undefined>(() => installedEnabled);
  const currentInstalled = existing;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [issue, setIssue] = useState<PreviewIssue | null>(null);
  const [mode, setMode] = useState<"fetching" | "installing" | "updating" | null>(null);
  const lock = useRef(false);
  const mounted = useRef(false);
  const token = useRef(0);
  const run = async (action: () => Promise<void>, operation: "fetching" | "installing" | "updating" = "fetching") => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(""); setIssue(null); setMode(operation);
    try { await action(); } catch (cause) { if (mounted.current) { const reason = issueOf(cause); setError(copyFor(reason, label, currentInstalled)); setIssue(reason); } }
    finally { if (mounted.current) { lock.current = false; setBusy(false); setMode(null); } }
  };
  const close = () => { if (lock.current) return; void run(async () => { const current = preview; if (current) await api.pluginDiscard(current.token); if (mounted.current) onClose(); }); };
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; token.current += 1; };
  }, []);
  const applyPreview = (next: InstallPreview) => {
    if (!mounted.current) return;
    const original = installed && next.id === installed.id;
    const replacement = original ? installed : next.replacing ? target?.existing(next) : undefined;
    setExisting(replacement);
    setExistingEnabled(original ? installedEnabled : replacement ? target?.enabled(replacement) : undefined);
    setPreview(next);
  };
  const read = () => {
    const current = preview;
    setPreview(null);
    void run(async () => { if (current) await api.pluginDiscard(current.token).catch(() => {}); const next = await api.pluginPreview(draft); applyPreview(next); });
  };
  const submit = () => {
    if (lock.current || market && !draft.url || !market && preview && (issue !== null || !preview.installable || pluginPreviewBlockKey(preview) || existing?.commit === preview.commit)) return;
    if (market) {
      void run(async () => {
        await api.pluginMarketAdd(draft);
        if (mounted.current) { onChanged({ kind: "market" }); onClose(); }
      });
      return;
    }
    if (!preview) { void run(async () => { const next = await api.pluginPreview(draft); applyPreview(next); }); return; }
    const current = preview;
    const generation = ++token.current;
    setMode(current.replacing ? "updating" : "installing");
    void run(async () => { await api.pluginInstall(current.token); if (!mounted.current || generation !== token.current) return; onChanged({ kind: current.replacing ? "update" : "install", title: current.title, version: current.version }); onClose(); }, current.replacing ? "updating" : "installing");
  };
  const title = market ? label("addMarket") : preview ? label(preview.replacing ? "reviewUpdate" : "reviewInstall") : label("fromGit");
  return <Dialog.Root open onOpenChange={(open) => { if (!open) close(); }}><Dialog.Portal>
    <Dialog.Overlay className="fixed inset-0 z-50 bg-(--color-markdown-table-backdrop)" />
    <Dialog.Content data-testid="plugin-install-dialog" aria-busy={busy} onEscapeKeyDown={(event) => { if (busy) event.preventDefault(); }}
      className="modal-in fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[min(632px,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-(--radius-pop) border border-(--color-border) bg-(--color-popup) p-4 text-(--color-foreground) shadow-(--shadow-pop) outline-none sm:p-5">
      <div className="flex shrink-0 items-center justify-between gap-3"><Dialog.Title className="text-[16px] font-semibold text-(--color-foreground-strong)">{title}</Dialog.Title><button disabled={busy} onClick={close} aria-label={label("close")} className="grid size-8 shrink-0 place-items-center rounded-md text-(--color-muted) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:opacity-45"><X size={15} /></button></div>
      <Dialog.Description className="mt-2 shrink-0 text-[13px] text-(--color-muted)">{label(market ? "marketHint" : "installHint")}</Dialog.Description>
      <form className="flex min-h-0 flex-1 flex-col" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <div className="scrollbar-thin mt-4 min-h-0 flex-1 space-y-4 overflow-y-auto">
        {!preview ? <>
          <label className="block space-y-1.5"><span>{label("repository")}</span><input autoFocus autoComplete="off" spellCheck={false} required disabled={busy} value={draft.url} onChange={(e) => setDraft({ ...draft, url: e.target.value })} placeholder="https://git.example.org/team/plugins.git" className={`${fieldClass} truncate overflow-hidden text-ellipsis font-mono`} /></label>
          <div className="grid gap-3 sm:grid-cols-2">{(["ref", "path"] as const).map((key) => <label key={key} className="block space-y-1.5"><span>{label(key)}</span><input disabled={busy} autoComplete="off" spellCheck={false} value={draft[key] ?? ""} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} placeholder={label(`${key}Placeholder`)} className={`${fieldClass} truncate font-mono`} /></label>)}</div>
        </> : <div className="space-y-3 rounded-(--radius-pop) border border-(--color-border) bg-(--color-background) p-3 sm:p-4"><PluginPreviewSummary preview={preview} installed={existing} installedEnabled={existingEnabled} t={t} /></div>}
        </div>
        {busy && <p role="status" className="mt-3 flex shrink-0 items-center gap-2 text-(--color-muted)"><LoaderCircle size={15} className="animate-spin motion-reduce:animate-none" aria-hidden />{label(mode ?? (preview ? "installing" : "fetching"))}</p>}
        {error && <p role="alert" className="mt-3 flex shrink-0 items-start gap-2 break-words border-t border-(--color-border) pt-3 text-(--color-tool-err)"><CircleAlert size={16} strokeWidth={1.5} className="mt-0.5 shrink-0" aria-hidden /><span>{error}</span></p>}
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-(--color-border) pt-3">
          {issue && <button type="button" disabled={busy} onClick={market ? submit : read} className={`${actionClass} mr-auto`}><RefreshCw size={14} />{label(market ? "add" : issue === "updatePreserved" || issue === "updateNeedsRecovery" ? "checkAgain" : "reFetch")}</button>}
          {preview && entry === "form" && <button type="button" disabled={busy} className={issue ? actionClass : `${actionClass} mr-auto`} onClick={() => void run(async () => { await api.pluginDiscard(preview.token); if (mounted.current) setPreview(null); })}><ArrowLeft size={14} />{label("back")}</button>}
          <button type="button" disabled={busy} onClick={close} className={actionClass}>{label("cancel")}</button>
          {!issue && <button disabled={busy || !!preview && (!preview.installable || !!pluginPreviewBlockKey(preview) || !!existing && preview.commit === existing.commit)} className={primaryClass} type="submit"><Download size={14} />{label(preview && (!preview.installable || pluginPreviewBlockKey(preview)) ? "notInstallable" : market ? "add" : preview ? preview.replacing ? "update" : "install" : "preview")}</button>}
        </div>
      </form>
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>;
}
