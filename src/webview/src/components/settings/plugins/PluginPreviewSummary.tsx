import { CircleCheck, CircleMinus, Download, Info, Puzzle, RefreshCw, ShieldCheck } from "lucide-react";
import type { InstalledPlugin, LoadableComponent, SkippedComponent } from "../../../../../shared/pluginCatalogIpc";
import type { Translate } from "./styles";
import { pluginComponentLabel } from "./pluginPresentation";
import { pluginBlockReasonKey, pluginSkippedReasonKey } from "./previewReasons";

function ComponentList({ items, skipped, t }: { items: LoadableComponent[] | SkippedComponent[]; skipped: boolean; t: Translate }): React.JSX.Element {
  return <ul className="divide-y divide-(--color-hairline) overflow-hidden rounded-(--radius-control-sm) border border-(--color-border) bg-(--color-background)" aria-label={t(skipped ? "settings.plugins.preview.skipped" : "settings.plugins.preview.loadable")}>
    {items.map((item, index) => {
      const skippedItem = skipped ? item as SkippedComponent : undefined;
      return <li key={`${item.kind}:${item.file}:${index}`} className="flex items-start gap-2 p-3 text-[13px]">
        {skipped ? <CircleMinus size={15} strokeWidth={1.5} className="mt-0.5 shrink-0 text-(--color-tool-warn)" aria-hidden /> : <CircleCheck size={15} strokeWidth={1.5} className="mt-0.5 shrink-0 text-(--color-tool-ok)" aria-hidden />}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">{item.file ? <code className="min-w-0 font-mono text-[13px] wrap-anywhere">{item.file}</code> : null}<span className="ml-auto text-[12px] text-(--color-muted)">{pluginComponentLabel(item.kind, t)}</span></div>
          {skippedItem && <p className="mt-0.5 wrap-anywhere text-(--color-muted)">{t(`settings.plugins.preview.skip.${pluginSkippedReasonKey(skippedItem.reason)}`)}</p>}
        </div>
      </li>;
    })}
  </ul>;
}

export interface PluginPreviewFacts {
  title: string;
  description: string;
  version: string;
  format: "native" | "bundle";
  unsupported: string[];
  source: InstalledPlugin["source"];
  commit: string;
  manifest?: InstalledPlugin["manifest"];
  loadable?: InstalledPlugin["loadable"];
  skipped?: InstalledPlugin["skipped"];
  blocked?: InstalledPlugin["blocked"];
  replacing?: boolean;
}

export function pluginPreviewBlockKey(preview: PluginPreviewFacts): string | null {
  return preview.blocked ? `settings.plugins.preview.block.${pluginBlockReasonKey(preview.blocked)}` : null;
}

export function PluginPreviewSummary({ preview, installed, installedEnabled = true, t, includeScope = true, includeHeader = true }: {
  preview: PluginPreviewFacts;
  installed?: Pick<InstalledPlugin, "commit" | "version">;
  installedEnabled?: boolean;
  t: Translate;
  includeScope?: boolean;
  includeHeader?: boolean;
}): React.JSX.Element {
  const label = (key: string) => t(`settings.plugins.${key}`);
  const blockKey = pluginPreviewBlockKey(preview);
  const upToDate = !!installed && preview.commit === installed.commit;
  return <section className="space-y-3" data-testid="plugin-preview-summary">
    {includeHeader && <div className="flex flex-wrap items-center gap-2"><Puzzle size={18} strokeWidth={1.4} className="text-(--color-muted)" aria-hidden /><h2 className="min-w-0 flex-1 font-semibold text-(--color-foreground-strong) wrap-anywhere">{preview.title}</h2>{installed && installed.version !== preview.version ? <span className="inline-flex items-center gap-1 font-mono text-[12px] text-(--color-muted)">{installed.version}<span aria-hidden>→</span>{preview.version}</span> : <span className="text-[13px] text-(--color-muted)">{preview.version}</span>}</div>}
    {includeHeader && preview.description && <p className="text-(--color-muted)">{preview.description}</p>}
    {!!preview.unsupported.length && <p className="text-[13px] text-(--color-tool-warn)">{label("unsupported")}: {preview.unsupported.map((value) => pluginComponentLabel(value, t)).join("、")}</p>}
    <dl className="space-y-2 text-[13px]">
      <div className="grid grid-cols-[104px_minmax(0,1fr)] gap-3"><dt className="text-(--color-muted)">{label("preview.source")}</dt><dd className="font-mono wrap-anywhere">{preview.source.url}</dd></div>
      <div className="grid grid-cols-[104px_minmax(0,1fr)] gap-3"><dt className="text-(--color-muted)">{label("subdir")}</dt><dd className="font-mono wrap-anywhere">{preview.source.path || "."}</dd></div>
      <div className="grid grid-cols-[104px_minmax(0,1fr)] gap-3"><dt className="text-(--color-muted)">{label("revision")}</dt><dd className="font-mono wrap-anywhere">{preview.commit}</dd></div>
      <div className="grid grid-cols-[104px_minmax(0,1fr)] gap-3"><dt className="text-(--color-muted)">{label("manifest")}</dt><dd className="font-mono wrap-anywhere">{preview.manifest?.chosen ?? (preview.format === "native" ? label("preview.nativeManifest") : label("none"))}</dd></div>
      {!!preview.manifest?.ignored.length && <><div className="grid grid-cols-[104px_minmax(0,1fr)] gap-3"><dt className="text-(--color-muted)">{label("ignored")}</dt><dd className="font-mono wrap-anywhere">{preview.manifest.ignored.join(" · ")}</dd></div><p className="text-[12px] text-(--color-muted)">{label("preview.ignoreWhy")}</p></>}
    </dl>
    {blockKey ? <div role="alert" className="flex items-start gap-2 rounded-(--radius-control-sm) bg-(--color-selected) p-3 text-(--color-tool-warn)"><Info size={15} strokeWidth={1.5} className="mt-0.5 shrink-0" aria-hidden /><p>{t(blockKey)}</p></div> : includeScope && <div className="flex items-start gap-2 rounded-(--radius-control-sm) bg-(--color-selected) p-3 text-[13px]">
      {preview.replacing ? <RefreshCw size={15} strokeWidth={1.5} className="mt-0.5 shrink-0 text-(--color-muted)" aria-hidden /> : <Download size={15} strokeWidth={1.5} className="mt-0.5 shrink-0 text-(--color-muted)" aria-hidden />}
      <div><strong className="font-medium text-(--color-foreground-strong)">{label(preview.replacing ? "scopeUpdate" : "scopeInstall")}</strong><p className="mt-0.5 text-(--color-muted)">{label(preview.replacing ? "replaceScope" : "installScope")}</p>{preview.replacing && <p className="mt-0.5 text-(--color-muted)">{label(installedEnabled ? "applyNew" : "willStayOff")}</p>}</div>
    </div>}
    {!!preview.loadable?.length && <section><h3 className="mb-2 text-(--color-foreground-strong)">{label("preview.loadable")} · {preview.loadable.length}</h3><ComponentList items={preview.loadable} skipped={false} t={t} /></section>}
    {!!preview.skipped?.length && <section><h3 className="mb-2 text-(--color-foreground-strong)">{label("preview.skipped")} · {preview.skipped.length}</h3><ComponentList items={preview.skipped} skipped t={t} /></section>}
    {preview.skipped?.some((item) => item.reason === "name-collision") && <p className="text-[12px] text-(--color-muted)">{label("sameNameInfo")}</p>}
    {upToDate && <p role="status" className="flex items-center gap-2 rounded-(--radius-control-sm) bg-(--color-selected) p-3 text-[13px] text-(--color-muted)"><CircleCheck size={15} strokeWidth={1.5} className="text-(--color-tool-ok)" aria-hidden />{label("upToDate")}</p>}
    <p className="flex items-start gap-2 text-[12px] text-(--color-muted)"><ShieldCheck size={15} strokeWidth={1.5} className="mt-0.5 shrink-0" aria-hidden />{label("noExecution")}</p>
  </section>;
}
