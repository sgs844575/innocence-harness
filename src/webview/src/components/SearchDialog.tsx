import * as Dialog from "@radix-ui/react-dialog";
import { CircleX, Search } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { Session } from "../../../shared/ipc";
import type { SearchFilter } from "../../../shared/sessionSearchIpc";
import type { SearchController } from "../state/useSessionSearch";
import { SearchRows } from "./search/SearchRows";
import { SearchCoverage, SearchEmpty, SearchFilters, SearchFooter, SearchNotice } from "./search/SearchSections";
import "./search/searchDialog.css";

export interface SearchCommand {
  id: string;
  label: string;
  kbd?: string;
  onSelect: () => void;
}

interface SearchDialogProps {
  t: (key: string) => string;
  open: boolean;
  sessions: Session[];
  commands?: SearchCommand[];
  search?: SearchController;
  onSelect: (id: string) => void;
  onClose: () => void;
}

export function SearchDialog(props: SearchDialogProps): React.JSX.Element | null {
  // 仅从原文返回时保留列表位置。新的一次打开由控制器从空查询开始。
  const savedTop = useRef(0);
  return props.open ? <SearchPanel {...props} savedTop={savedTop} /> : null;
}

function SearchPanel({ t, sessions, commands = [], search, onSelect, onClose, savedTop }: SearchDialogProps & {
  savedTop: RefObject<number>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const listId = useId();
  const infoId = useId();
  const [expanded, setExpanded] = useState(false);
  const [localQuery, setLocalQuery] = useState("");
  const [preedit, setPreedit] = useState<string>();
  const composing = useRef(false);
  const [opener] = useState(() => document.activeElement);
  const cancelled = useRef(false);
  const [localIndex, setLocalIndex] = useState<number>();
  const nextBatch = useRef<number | null>(null);
  const query = search?.query ?? localQuery;
  const phrase = query.trim();
  const full = phrase ? search : undefined;
  const pending = full?.phase === "preparing" || full?.phase === "searching";
  const recent = useMemo(() => {
    if (search && phrase) return [];
    const text = phrase.toLowerCase();
    return sessions.filter(s => !s.aux && (!text || s.title.toLowerCase().includes(text)))
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 12);
  }, [sessions, phrase, !!search]);

  const hits = pending ? [] : full?.hits ?? [];
  const suggestions = pending || full && (full.filter !== "all" || full.phase === "error") ? [] :
    commands.filter(c => c.label.toLowerCase().includes(phrase.toLowerCase()));
  const count = suggestions.length + hits.length + recent.length;
  const first = recent.length || hits.length ? suggestions.length + (full?.selected ?? 0) : 0;
  const active = Math.min(localIndex ?? first, count - 1);
  const activeId = active >= 0 ? `${listId}-${active}` : undefined;
  const focusInput = () => input.current?.focus({ preventScroll: true });
  const reveal = () => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  };
  const reset = () => {
    nextBatch.current = null;
    setLocalIndex(undefined);
    if (scroll.current) scroll.current.scrollTop = 0;
  };

  useLayoutEffect(reveal, [activeId, expanded]);
  useLayoutEffect(() => {
    if (!full || nextBatch.current === null || full.phase === "loadingMore") return;
    const start = nextBatch.current;
    nextBatch.current = null;
    if (full.phase === "ready" && hits.length > start) {
      setLocalIndex(undefined);
      full.selectIndex(start);
      focusInput();
    }
  }, [full?.phase, hits.length]);

  function cancel() {
    savedTop.current = 0;
    cancelled.current = true;
    onClose();
  }

  // 兼容未接入全文搜索端口的宿主，沿用只按标题查找的行为。
  useEffect(() => {
    if (search) return;
    focusInput();
    const escape = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && !composing.current && e.keyCode !== 229 && !e.repeat) cancel();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [!!search]);

  function update(value: string) {
    if (query === value) return;
    reset();
    setExpanded(false);
    if (search) search.setQuery(value);
    else setLocalQuery(value);
  }

  function filter(value: SearchFilter) {
    if (value === full?.filter) return;
    reset();
    full?.setFilter(value);
  }

  function retry() {
    reset();
    focusInput();
    full?.retry();
  }

  function more() {
    if (!full?.hasMore || full.phase !== "ready" || nextBatch.current !== null) return;
    nextBatch.current = hits.length;
    full.more();
  }

  function choose(index: number) {
    if (composing.current || index < 0 || index >= count || full?.phase === "verifying") return;
    const item = index - suggestions.length;
    if (item < 0) suggestions[index].onSelect();
    else if (full) {
      if (full.phase !== "ready") return;
      savedTop.current = scroll.current?.scrollTop ?? 0;
      setLocalIndex(undefined);
      full.choose(item);
      return;
    } else onSelect(recent[item].id);
    savedTop.current = 0;
    onClose();
  }

  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (search) event.stopPropagation();
    if (event.defaultPrevented || event.nativeEvent.isComposing || composing.current || event.keyCode === 229) return;
    const key = event.key;
    if (event.repeat && (key === "Enter" || key === " " && event.target !== input.current)) {
      event.preventDefault();
      return;
    }
    if (event.target === input.current && key === "Enter") {
      event.preventDefault();
      choose(active);
      return;
    }
    const radio = (event.target as Element).matches('[role="radio"]');
    if (event.target !== input.current && !radio) return;
    const step = key === "ArrowDown" ? 1 : key === "ArrowUp" ? -1 :
      radio ? 0 : key === "PageDown" ? 4 : key === "PageUp" ? -4 : 0;
    if (!step) return;
    event.preventDefault();
    focusInput();
    if (full && full.phase !== "ready") return;
    if (active + step >= count && full?.hasMore) return more();
    const next = Math.max(0, Math.min(active + step, count - 1));
    if (full && hits.length && next >= suggestions.length) {
      setLocalIndex(undefined);
      full.selectIndex(next - suggestions.length);
    } else if (count) setLocalIndex(next);
  }

  const body = <>
    <header>
      <Search size={16} aria-hidden />
      <input ref={input} type="text" role={search ? "combobox" : undefined} spellCheck={false} autoCapitalize="off"
        autoComplete="off" maxLength={512} value={preedit ?? query} placeholder={t(search ? "search.full.placeholder" : "search.placeholder")}
        aria-autocomplete="list" aria-expanded={search ? true : undefined} aria-label={t("search.full.search")}
        aria-controls={listId} aria-activedescendant={activeId}
        onCompositionStart={event => { composing.current = true; setPreedit(event.currentTarget.value); }}
        onCompositionEnd={event => { composing.current = false; setPreedit(undefined); update(event.currentTarget.value); }}
        onChange={event => {
          if (composing.current || (event.nativeEvent as InputEvent).isComposing) setPreedit(event.target.value);
          else update(event.target.value);
        }}
      />
      {query && <button type="button" aria-label={t("search.full.clear")}
        onClick={() => { update(""); focusInput(); }}><CircleX size={16} aria-hidden /></button>}
      <button className="search-escape" type="button" aria-label={t("search.full.close")} onClick={cancel}>{t("search.full.escape")}</button>
    </header>
    {full && <SearchFilters t={t} filter={full.filter} change={filter} />}
    {expanded && <SearchCoverage t={t} id={infoId} />}
    {full && !pending && <SearchNotice search={full} t={t} retry={retry} />}
    <div ref={scroll} data-testid="search-results" className="search-scroll scrollbar-thin" data-short={!full}>
      <SearchRows t={t} sessions={sessions} commands={suggestions} recent={recent} hits={hits} query={phrase}
        active={active} listId={listId} busy={pending || full?.phase === "loadingMore" || full?.phase === "verifying"} choose={choose} />
      {!count && <SearchEmpty t={t} query={phrase} search={full} retry={retry} reset={() => { filter("all"); focusInput(); }} />}
    </div>
    {search && <SearchFooter t={t} search={full} infoId={infoId} expanded={expanded} toggle={() => setExpanded(!expanded)} more={more} />}
  </>;

  if (!search) return <>
    <button type="button" className="search-overlay" aria-label={t("sidebar.close")} onClick={cancel} />
    <div className="session-search" role="dialog" aria-label={t("search.title")} onKeyDown={keyDown}>{body}</div>
  </>;
  return <Dialog.Root open onOpenChange={open => { if (!open) cancel(); }}><Dialog.Portal>
    <Dialog.Overlay className="search-overlay" onMouseDown={event => event.preventDefault()} onClick={cancel} />
    <Dialog.Content className="session-search" data-testid="search-dialog" aria-modal aria-describedby={undefined}
      onKeyDown={keyDown}
      onOpenAutoFocus={event => {
        event.preventDefault();
        focusInput();
        if (scroll.current) scroll.current.scrollTop = full ? savedTop.current : 0;
        reveal();
      }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (!cancelled.current) return;
        const origin = opener instanceof HTMLElement && opener !== document.body && opener.isConnected && !opener.closest("[inert],:disabled,[hidden]") ?
          opener : document.querySelector<HTMLElement>('[data-testid="chat-composer"] textarea');
        origin?.focus({ preventScroll: true });
      }}
      onInteractOutside={event => event.preventDefault()}
      onEscapeKeyDown={event => {
        event.preventDefault();
        if (event.repeat || event.isComposing || event.keyCode === 229 || composing.current) return;
        if (expanded) { setExpanded(false); focusInput(); }
        else cancel();
      }}
      onClickCapture={event => { if (event.detail > 1) { event.preventDefault(); event.stopPropagation(); } }}>
      <Dialog.Title className="sr-only">{t("search.full.search")}</Dialog.Title>
      {body}
    </Dialog.Content>
  </Dialog.Portal></Dialog.Root>;
}
