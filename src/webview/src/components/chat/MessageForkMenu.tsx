// 用户消息分叉菜单：portal 逃出时间线裁剪；关闭立即还原焦点，不留下延迟回抢。
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Ellipsis, GitFork, Info, LoaderCircle } from "lucide-react";

const EDGE = 12;
const GAP = 4;
const WIDTH = 296;

interface Props {
  t: (key: string) => string;
  onFork: () => void;
  forkPending?: boolean;
  forkRunning?: boolean;
}

interface Position {
  left: number;
  top: number;
  placement: "top" | "bottom";
}

/** 贴触发器右缘，下方放不下再翻到上方，两侧都不足时收进视口。 */
function placeMenu(rect: DOMRect, width: number, height: number): Position {
  const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
  const viewportHeight = document.documentElement.clientHeight || window.innerHeight;
  const menuWidth = Math.min(width, Math.max(0, viewportWidth - EDGE * 2));
  const left = Math.max(EDGE, Math.min(rect.right - menuWidth, viewportWidth - EDGE - menuWidth));
  let top = rect.bottom + GAP;
  let placement: Position["placement"] = "bottom";
  if (top + height > viewportHeight - EDGE) {
    const above = rect.top - GAP - height;
    if (above >= EDGE) {
      top = above;
      placement = "top";
    } else {
      top = Math.max(EDGE, viewportHeight - EDGE - height);
    }
  }
  return { left: Math.round(left), top: Math.round(top), placement };
}

export function MessageForkMenu({ t, onFork, forkPending = false, forkRunning = false }: Props): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const itemRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const disabled = forkPending || forkRunning;
  const title = forkPending ? t("chat.fork.loading") : t("chat.fork.action");
  const description = forkPending ? t("chat.fork.loadingSlow") : forkRunning ? t("chat.fork.running") : t("chat.fork.actionDesc");

  const place = useCallback((): void => {
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const next = placeMenu(trigger.getBoundingClientRect(), menu.offsetWidth || WIDTH, menu.offsetHeight);
    menu.style.left = `${next.left}px`;
    menu.style.top = `${next.top}px`;
    menu.dataset.placement = next.placement;
  }, []);

  // 内容从禁用/创建中切到就绪会改变高度；布局 阶段重算，避免旧位置先被绘制。
  useLayoutEffect(() => {
    if (!open) return;
    place();
    itemRef.current?.focus({ preventScroll: true });
  }, [description, disabled, open, place, title]);

  const close = useCallback((restoreFocus: boolean) => {
    setOpen(false);
    if (restoreFocus && triggerRef.current?.isConnected) {
      triggerRef.current.focus({ preventScroll: true });
    }
  }, []);

  const toggle = () => {
    if (open) close(true);
    else setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (!trigger || !menu) return;

    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node) || menu.contains(target) || trigger.contains(target)) return;
      close(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close(true);
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        close(true);
        return;
      }
      const item = itemRef.current;
      if (!item) return;
      if (["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        item.focus({ preventScroll: true });
      }
    };
    const onScroll = (event: Event): void => {
      if (event.target instanceof Node && menu.contains(event.target)) return;
      close(false);
    };

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", place);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", place);
    };
  }, [close, open, place]);

  const itemClass = `flex w-full min-w-0 cursor-pointer items-start gap-2 rounded-(--radius-row) border-0 bg-transparent px-3 py-2 text-left text-(--color-foreground) transition-colors duration-(--duration-quick) ease-(--ease-smooth-out) hover:bg-(--color-hover) focus:bg-(--color-hover) focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-(--color-accent) aria-disabled:cursor-not-allowed aria-disabled:opacity-(--state-disabled-opacity) aria-disabled:hover:bg-transparent motion-reduce:transition-none`;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={t("chat.fork.menu")}
        title={t("chat.fork.menu")}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " " || event.key === "ArrowDown") {
            event.preventDefault();
            if (!open) setOpen(true);
          }
        }}
        className={`relative z-10 grid size-7 place-items-center rounded-md text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--color-accent) ${open ? "bg-(--color-hover) text-(--color-foreground)" : ""}`}
      >
        <Ellipsis size={14} strokeWidth={1.5} />
      </button>
      {open && createPortal(
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={t("chat.fork.menu")}
          data-state="open"
          data-placement="bottom"
          className={`dropdown-in fixed z-50 w-[296px] max-w-[calc(100vw-24px)] origin-top-right overflow-y-auto rounded-(--radius-pop) border border-(--color-border) bg-(--color-popup) p-1 shadow-(--shadow-pop) data-[placement=top]:origin-bottom-right`}
          style={{ left: 0, top: 0, maxHeight: `calc(100dvh - ${EDGE * 2}px)` }}
        >
          <button
            ref={itemRef}
            type="button"
            role="menuitem"
            aria-disabled={disabled || undefined}
            aria-description={disabled ? description : undefined}
            data-loading={forkPending || undefined}
            onClick={() => {
              if (disabled) return;
              close(true);
              onFork();
            }}
            className={itemClass}
          >
            <span className="grid h-(--layout-capsule-line-height) w-(--icon-size-sm) shrink-0 place-items-center text-(--color-muted)">
              {forkPending ? <LoaderCircle size={14} strokeWidth={1.5} className="animate-spin motion-reduce:animate-none" /> : <GitFork size={14} strokeWidth={1.5} />}
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="text-(length:--font-size-body) leading-(--layout-capsule-line-height) font-medium text-(--color-foreground)">{title}</span>
              <span className="text-(length:--font-size-meta) leading-(--line-height-small) break-words text-(--color-muted)">{description}</span>
            </span>
          </button>
          {!disabled && (
            <div className="mt-1 flex items-start gap-2 border-t border-(--color-hairline) px-3 pt-2 pb-1 text-(length:--font-size-meta) leading-(--line-height-small) break-words text-(--color-muted)">
              <Info size={14} strokeWidth={1.5} className="mt-1 shrink-0 text-(--color-faint)" />
              <span>{t("chat.fork.shared")}</span>
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}
