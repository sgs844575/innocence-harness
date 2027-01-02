import { useLayoutEffect, useRef } from "react";
import type { SearchHit } from "../../../../shared/sessionSearchIpc";

export const searchMarkClass = "rounded-sm bg-[color-mix(in_srgb,var(--color-tool-warn)_36%,transparent)]! font-(--font-weight-emphasis) text-(--color-foreground-strong) underline underline-offset-2 outline-none";
export const excerptClass = "min-w-0 max-w-full wrap-anywhere rounded-(--radius-control-sm) border border-(--color-border) bg-(--color-panel) p-3 text-(length:--font-size-small) text-(--color-foreground)";

export function SearchText({ text, hit, offset = hit.offset }: { text: string; hit: SearchHit; offset?: number }) {
  if (!hit.match || !text.startsWith(hit.match, offset)) return <>{text}</>;
  return <>{text.slice(0, offset)}<mark data-search-current="" tabIndex={-1} className={searchMarkClass}>{hit.match}</mark>{text.slice(offset + hit.match.length)}</>;
}

export function SearchTitle({ title, hit }: { title: string; hit: SearchHit }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const mark = ref.current?.querySelector("mark");
    mark?.focus({ preventScroll: true });
    mark?.scrollIntoView?.({ behavior: "instant", block: "nearest", inline: "center" });
  }, [hit.key, title]);
  return <span ref={ref} title={title} className="min-w-0 flex-1 overflow-hidden whitespace-nowrap font-(--font-weight-emphasis) text-(--color-foreground-strong)">
    <SearchText text={title} hit={hit} />
  </span>;
}

export function SearchExcerpt({ t, hit, long }: { t: (key: string) => string; hit: SearchHit; long?: boolean }) {
  const hint = [t("search.match.excerpt"), hit.source === "attachment" ? t("search.match.attachment") : t("search.full." + hit.source),
    hit.attachmentNo && t("search.full.attachmentNo").replace("{n}", String(hit.attachmentNo)),
    hit.page && t("search.full.page").replace("{n}", String(hit.page)),
    hit.run && t("search.full.run").replace("{n}", String(hit.run)),
    long && t("search.match.long")].filter(Boolean).join(" · ");
  return <div className={excerptClass}>
    <span className="block text-(length:--font-size-meta) text-(--color-muted)">{hint}</span>
    <p className={"mt-2 whitespace-pre-wrap" + (hit.source === "tool" ? " font-mono" : "")}>
      {hit.before}<mark data-search-current="" tabIndex={-1} className={searchMarkClass}>{hit.match}</mark>{hit.after}
    </p>
  </div>;
}
