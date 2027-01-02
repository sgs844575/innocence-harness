import * as Dialog from "@radix-ui/react-dialog";
import { CircleMinus, Trash2, X } from "lucide-react";
import type { InstalledPlugin } from "../../../../../shared/pluginCatalogIpc";
import type { Translate } from "./styles";
import { pluginComponentLabel } from "./pluginPresentation";

export function UninstallDialog({ plugin, t, busy, onCancel, onConfirm }: {
  plugin: InstalledPlugin;
  t: Translate;
  busy: boolean;
  onCancel(): void;
  onConfirm(): void;
}): React.JSX.Element {
  const label = (key: string) => t(`settings.plugins.${key}`);
  const title = label("removeQuestion").replace("{name}", plugin.title);
  return <Dialog.Root open onOpenChange={(open) => { if (!open && !busy) onCancel(); }}><Dialog.Portal>
    <Dialog.Overlay className="fixed inset-0 z-50 bg-(--color-markdown-table-backdrop)" />
    <Dialog.Content data-testid="plugin-uninstall-dialog" className="modal-in fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[min(456px,calc(100vw-2rem))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-(--radius-pop) border border-(--color-border) bg-(--color-popup) text-(--color-foreground) shadow-(--shadow-pop) outline-none"
      onOpenAutoFocus={(event) => { event.preventDefault(); const content = event.currentTarget as HTMLElement | null; content?.querySelector<HTMLButtonElement>("[data-uninstall-cancel]")?.focus(); }}>
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-(--color-hairline) px-4 py-3 sm:px-5"><Dialog.Title className="text-[16px] font-semibold text-(--color-foreground-strong)">{title}</Dialog.Title><Dialog.Close disabled={busy} type="button" aria-label={label("close")} className="grid size-8 shrink-0 place-items-center rounded-md text-(--color-muted) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:opacity-45"><X size={16} strokeWidth={1.5} aria-hidden /></Dialog.Close></header>
      <div role="region" aria-label={title} tabIndex={0} className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-4 py-4 text-[13px] sm:px-5">
        <Dialog.Description className="text-(--color-muted)">{label("removeScope")}</Dialog.Description>
        <dl className="my-3 space-y-2 text-[13px]"><div className="grid grid-cols-[104px_minmax(0,1fr)] gap-3"><dt className="text-(--color-muted)">{label("managed")}</dt><dd className="font-mono wrap-anywhere">{plugin.id} · {plugin.version}</dd></div><div className="grid grid-cols-[104px_minmax(0,1fr)] gap-3"><dt className="text-(--color-muted)">{label("manifest")}</dt><dd className="font-mono wrap-anywhere">{plugin.manifest?.chosen ?? (plugin.format === "native" ? label("preview.nativeManifest") : label("none"))}</dd></div></dl>
        <p>{label("releaseHint")}</p>
        {!!plugin.loadable?.length && <ul className="my-3 divide-y divide-(--color-hairline) overflow-hidden rounded-(--radius-control-sm) border border-(--color-border) bg-(--color-background)">{plugin.loadable.map((item, index) => <li key={`${item.kind}:${item.file}:${index}`} className="flex items-start gap-2 p-2.5"><CircleMinus size={15} strokeWidth={1.5} className="mt-0.5 shrink-0 text-(--color-muted)" aria-hidden />{item.invocation || item.file ? <code className="min-w-0 font-mono wrap-anywhere">{item.invocation || item.file}</code> : <span className="min-w-0 wrap-anywhere">{pluginComponentLabel(item.kind, t)}</span>}</li>)}</ul>}
        <p className="text-(--color-muted)">{label("keepData")}</p>
      </div>
      <footer className="flex shrink-0 justify-end gap-2 border-t border-(--color-border) px-4 py-3 sm:px-5"><button data-uninstall-cancel="" type="button" disabled={busy} onClick={onCancel} className="rounded-md border border-(--color-border) px-3 py-1.5 text-[13px] hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:opacity-45">{label("cancel")}</button><button type="button" disabled={busy} onClick={onConfirm} className="inline-flex items-center gap-1.5 rounded-md border border-(--color-tool-err) px-3 py-1.5 text-[13px] text-(--color-tool-err) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:opacity-45"><Trash2 size={14} strokeWidth={1.5} aria-hidden />{label(busy ? "uninstalling" : "confirmRemove")}</button></footer>
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>;
}
