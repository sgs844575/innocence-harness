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
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (pop.contains(target) || trigger.contains(target)) return;
      close();
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
      trigger.focus();
    };
    const onScroll = (event: Event): void => {
      if (event.target instanceof Node && pop.contains(event.target)) return;
      close();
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
  }, [close, openKind]);

  return { openKind, position, toggle, close, setTriggerRef, setPopRef };
}
