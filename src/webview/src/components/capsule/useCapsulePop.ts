import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { CapsuleKind } from "../../state/capsuleRow";
import { placePopAbove } from "../../state/popoverPlacement";

export interface CapsulePopPosition {
  left: number;
  top: number;
}

function tokenPixels(name: string, fallback: number): number {
  const value = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue(name));
  return Number.isFinite(value) ? value : fallback;
}

/** 单开浮层：Esc/外点关闭，滚动收起，窗口 resize 重算 fixed 位置。 */
export function useCapsulePop() {
  const [openKind, setOpenKind] = useState<CapsuleKind | null>(null);
  const [position, setPosition] = useState<CapsulePopPosition>({ left: 0, top: 0 });
  const triggersRef = useRef(new Map<CapsuleKind, HTMLButtonElement>());
  const popsRef = useRef(new Map<CapsuleKind, HTMLDivElement>());

  const setTriggerRef = useCallback((kind: CapsuleKind, element: HTMLButtonElement | null) => {
    if (element) triggersRef.current.set(kind, element);
    else triggersRef.current.delete(kind);
  }, []);

  const setPopRef = useCallback((kind: CapsuleKind, element: HTMLDivElement | null) => {
    if (element) popsRef.current.set(kind, element);
    else popsRef.current.delete(kind);
  }, []);

  const close = useCallback(() => setOpenKind(null), []);
  const closeToTrigger = useCallback((kind: CapsuleKind) => {
    setOpenKind(null);
    triggersRef.current.get(kind)?.focus({ preventScroll: true });
  }, []);
  const toggle = useCallback((kind: CapsuleKind) => {
    setOpenKind((current) => (current === kind ? null : kind));
  }, []);

  useLayoutEffect(() => {
    if (openKind === null) return;
    const trigger = triggersRef.current.get(openKind);
    const pop = popsRef.current.get(openKind);
    if (!trigger || !pop) return;

    const place = (): void => {
      const viewport = {
        width: document.documentElement.clientWidth || window.innerWidth,
        height: document.documentElement.clientHeight || window.innerHeight,
      };
      const edge = tokenPixels("--layout-capsule-pop-edge", 12);
      const offset = tokenPixels("--layout-capsule-pop-offset", 4);
      const next = placePopAbove(
        trigger.getBoundingClientRect(),
        { width: pop.offsetWidth, height: pop.offsetHeight },
        viewport,
        edge,
        offset,
      );
      setPosition((current) => (current.left === next.left && current.top === next.top ? current : next));
    };

    place();
    if (openKind === "activity") {
      pop.querySelector<HTMLButtonElement>('[data-testid="capsule-activity-close"]')?.focus({ preventScroll: true });
    }
    const size = openKind === "activity" && typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : undefined;
    size?.observe(pop);
    const onOutside = (event: PointerEvent | FocusEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (pop.contains(target) || trigger.contains(target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      // 搜索等浮层可通过快捷键接管焦点。收起期间也不能抢回按键或把焦点移到后台。
      if (openKind === "activity" && !pop.contains(document.activeElement)) return;
      if (openKind === "activity" && event.key === "Tab") {
        const actions = pop.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
        const first = actions[0], last = actions[actions.length - 1];
        if (first && document.activeElement === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
        return;
      }
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (!event.repeat) closeToTrigger(openKind);
    };
    const onScroll = (event: Event): void => {
      if (event.target instanceof Node && pop.contains(event.target)) return;
      close();
    };

    document.addEventListener("pointerdown", onOutside, true);
    if (openKind === "activity") document.addEventListener("focusin", onOutside, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", place);
    return () => {
      size?.disconnect();
      document.removeEventListener("pointerdown", onOutside, true);
      if (openKind === "activity") document.removeEventListener("focusin", onOutside, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", place);
    };
  }, [close, closeToTrigger, openKind]);

  return { openKind, position, toggle, close, closeToTrigger, setTriggerRef, setPopRef };
}
