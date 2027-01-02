import { ChevronDown, CircleAlert, Info, LoaderCircle, SearchX } from "lucide-react";
import type { SearchFilter } from "../../../../shared/sessionSearchIpc";
import type { SearchController } from "../../state/useSessionSearch";
import type { SearchText } from "./SearchRows";

const filters: SearchFilter[] = ["all", "title", "message", "tool", "attachment"];
type TextProps = { t: SearchText };

export function SearchFilters({ t, filter, change }: TextProps & {
  filter: SearchFilter;
  change(value: SearchFilter): void;
}) {
  return <div role="radiogroup" aria-label={t("search.full.scope")} className="search-filters">
    {filters.map((value, index) => <button type="button" role="radio" aria-checked={filter === value}
      key={value} tabIndex={value === filter ? 0 : -1} onClick={() => change(value)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === "Home" ? 0 : event.key === "End" ? filters.length - 1 :
          (index + (event.key === "ArrowLeft" ? -1 : 1) + filters.length) % filters.length;
        event.currentTarget.parentElement?.querySelectorAll("button")[next]?.focus();
        change(filters[next]);
      }}>{t(`search.full.${value}`)}</button>)}
  </div>;
}

export function SearchCoverage({ t, id }: TextProps & { id: string }) {
  return <div className="search-coverage scrollbar-thin" id={id} tabIndex={0}>
    <strong>{t("search.full.scopeTitle")}</strong>
    <p>{t("search.full.scopeBody")}</p>
    <p>{t("search.full.scopeLimit")}</p>
  </div>;
}

export function SearchNotice({ t, search, retry }: TextProps & { search: SearchController; retry(): void }) {
  const verifying = search.phase === "verifying";
  const failed = search.phase === "error" && search.hits.length > 0;
  if (!search.stale && !search.partial && !verifying && !failed) return null;
  const Icon = verifying ? LoaderCircle : CircleAlert;
  return <div className="search-notice" role={failed ? "alert" : "status"}>
    <Icon size={15} className={verifying ? "animate-spin" : undefined} aria-hidden />
    <span className="min-w-0 flex-1 wrap-anywhere">{verifying ? t("search.full.verifying") : [
      search.stale && t("search.full.stale"), failed ? t("search.full.readFail") : search.partial && t("search.full.partial"),
    ].filter(Boolean).join(" ")}</span>
    {!verifying && (failed || search.partial) && <button type="button" onClick={retry}>{t("search.full.retry")}</button>}
  </div>;
}

export function SearchEmpty({ t, query, search, retry, reset }: TextProps & {
  query: string; search?: SearchController; retry(): void; reset(): void;
}) {
  const preparing = search?.phase === "preparing";
  const busy = preparing || search?.phase === "searching";
  const failed = search?.phase === "error";
  const Icon = busy ? LoaderCircle : failed ? CircleAlert : SearchX;
  const title = preparing ? "search.full.indexing" : busy ? "search.full.busy" :
    failed ? "search.full.readFail" : query ? "search.empty" : "search.full.blank";
  const hint = preparing ? "search.full.indexHint" : failed ? "search.full.readHint" :
    search?.filter === "attachment" ? "search.full.noText" : "search.full.emptyHint";
  return <div className="search-empty" role={failed ? "alert" : "status"}>
    <Icon size={busy ? 20 : 24} className={busy ? "animate-spin" : undefined} aria-hidden />
    <strong>{t(title)}</strong>
    {(!busy || preparing) && <span>{t(hint)}</span>}
    {failed ? <button type="button" onClick={retry}>{t("search.full.retry")}</button> :
      !busy && search && search.filter !== "all" && <button type="button" onClick={reset}>{t("search.full.emptyAll")}</button>}
  </div>;
}

export function SearchFooter({ t, search, infoId, expanded, toggle, more }: TextProps & {
  search?: SearchController; infoId: string; expanded: boolean; toggle(): void; more(): void;
}) {
  const loading = search?.phase === "loadingMore";
  const count = search?.hits.length ?? 0;
  const showCount = search?.phase === "ready" || loading;
  return <footer className="search-footer">
    <button type="button" aria-expanded={expanded} aria-controls={expanded ? infoId : undefined} onClick={toggle}>
      <Info size={14} aria-hidden />{t("search.full.coverage")}
    </button>
    <span className="flex-1" />
    {showCount && <span role="status">{t(search.hasMore ? "search.full.showing" : count === 1 ?
      "search.full.one" : "search.full.found").replace("{n}", String(count))}</span>}
    {showCount && search.hasMore && <button type="button" onClick={more} aria-disabled={loading}>
      {t(loading ? "search.full.loadingMore" : "search.full.more")}<ChevronDown size={13} aria-hidden />
    </button>}
  </footer>;
}
