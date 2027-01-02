import { useCallback, useEffect, useLayoutEffect, type RefObject } from "react";
import { ArrowLeft, ChevronDown, ChevronUp, Heading, MessageSquareText, Paperclip, SquareTerminal, X } from "lucide-react";
import type { SearchMatchNavigation } from "../../state/useSessionSearch";
import type { SearchHit } from "../../../../shared/sessionSearchIpc";

type Translate = (key: string) => string;
const sources = { title: Heading, message: MessageSquareText, tool: SquareTerminal, attachment: Paperclip };
const button = "flex shrink-0 items-center justify-center rounded-(--radius-control-sm) hover:bg-(--color-hover) hover:text-(--color-foreground-strong) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:opacity-40";

/** 等聚合轮、工具组和对应回执真正展开后定位一次。其后的滚动交给用户。 */
export function useSearchLocation(hit: SearchHit | undefined, ref: RefObject<HTMLDivElement | null>, locate: () => void) {
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !hit || hit.source === "title") return;
    const position = () => {
      const mark = root.querySelector<HTMLElement>("mark[data-search-current]");
      if (!mark || mark.closest("[hidden], [inert]")) return false;
      mark.focus({ preventScroll: true });
      mark.scrollIntoView?.({ behavior: "instant", block: "center", inline: "nearest" });
      locate();
      return true;
    };
    if (position()) return;
    const observer = new MutationObserver(() => { if (position()) observer.disconnect(); });
    observer.observe(root, { subtree: true, childList: true });
    return () => observer.disconnect();
  }, [hit, ref, locate]);
}

export function SearchMatchBar({ t, navigation, input }: {
  t: Translate; navigation: SearchMatchNavigation; input: RefObject<HTMLTextAreaElement | null>;
}) {
  const { index, total, hasMore, previous, next, back, end, hit, busy } = navigation;
  const Icon = sources[hit.source];
  const dismiss = useCallback(() => {
    end();
    input.current?.focus({ preventScroll: true });
  }, [end, input]);
  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable=true], [role=textbox], [role=combobox], details[open]")) return;
      // 关闭的原生菜单仍保留带 open 动画标记的子树，只有可操作的弹层先处理退出。
      const layers = document.querySelectorAll('[role="dialog"], [role="alertdialog"]:not([data-request-id]), [role="menu"][data-state="open"], [role="listbox"]');
      if (Array.from(layers).some((layer) => !layer.closest('details:not([open]), [inert], [hidden], [aria-hidden="true"]'))) return;
      event.preventDefault();
      dismiss();
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [dismiss]);
  const label = (name: string) => t("search.match." + name);
  return (
    <div className="@container shrink-0">
      <div role="group" aria-label={label("bar")} aria-busy={busy}
        className="flex min-w-0 flex-wrap items-center gap-1 border-b border-(--color-border) px-4 py-1 text-(length:--font-size-meta) text-(--color-muted) @max-[580px]:px-3 @max-[430px]:gap-0.5">
        <button type="button" className={button + " min-h-7 gap-1.5 px-2 text-(length:--font-size-small) text-(--color-foreground) @max-[580px]:px-1"} onClick={back}>
          <ArrowLeft size={14} strokeWidth={1.5} aria-hidden />{label("back")}
        </button>
        <span className="ml-1 flex items-center gap-2 border-l border-(--color-border) pl-3 @max-[580px]:sr-only">
          <Icon size={14} strokeWidth={1.5} aria-hidden />{t("search.full." + hit.source)}
        </span>
        <span className="ml-auto whitespace-nowrap tabular-nums" role="status">{index + 1} / {total}{hasMore ? "+" : ""}</span>
        <button type="button" className={button + " size-7"} disabled={busy || index === 0} aria-label={label("previous")} title={label("previous")} onClick={previous}>
          <ChevronUp size={16} strokeWidth={1.5} aria-hidden />
        </button>
        <button type="button" className={button + " size-7"} disabled={busy || (index >= total - 1 && !hasMore)} aria-label={label("next")} title={label("next")} onClick={next}>
          <ChevronDown size={16} strokeWidth={1.5} aria-hidden />
        </button>
        <button type="button" className={button + " size-7"} aria-label={label("end")} title={label("end")} onClick={dismiss}>
          <X size={16} strokeWidth={1.5} aria-hidden />
        </button>
      </div>
    </div>
  );
}
