import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { resolveCollapse, type CapsuleKind, type MeasuredCapsule } from "../../state/capsuleRow";

interface CollapseState {
  hide: Record<CapsuleKind, boolean>;
  wrap: boolean;
}

const EMPTY: CollapseState = {
  hide: { todo: false, git: false, activity: false },
  wrap: false,
};

function pixels(value: string, fallback: number): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function sameCollapse(a: CollapseState, b: CollapseState): boolean {
  return a.wrap === b.wrap && a.hide.todo === b.hide.todo && a.hide.git === b.hide.git && a.hide.activity === b.hide.activity;
}

/** 量出胶囊完整/最窄宽度；≤640px 的 4px 行距在传入纯函数前归一化。 */
export function useCapsuleCollapse(kinds: readonly CapsuleKind[]) {
  const rowRef = useRef<HTMLDivElement>(null);
  const capsulesRef = useRef(new Map<CapsuleKind, HTMLButtonElement>());
  const [collapse, setCollapse] = useState<CollapseState>(EMPTY);
  const kindKey = kinds.join("|");

  const setCapsuleRef = useCallback((kind: CapsuleKind, element: HTMLButtonElement | null) => {
    if (element) capsulesRef.current.set(kind, element);
    else capsulesRef.current.delete(kind);
  }, []);

  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;

    const measure = (): void => {
      const measured: MeasuredCapsule[] = [];
      for (const kind of kinds) {
        const button = capsulesRef.current.get(kind);
        const label = button?.querySelector<HTMLElement>("[data-capsule-label]");
        if (!button || !label) continue;
        const icon = button.querySelector<HTMLElement>("[data-capsule-icon]");
        const secondary = button.querySelector<HTMLElement>("[data-capsule-secondary]");
        const style = getComputedStyle(button);
        const gap = pixels(style.columnGap, 6);
        const padding = pixels(style.paddingLeft, 8) + pixels(style.paddingRight, 10);
        const border = pixels(style.borderLeftWidth, 0.5) + pixels(style.borderRightWidth, 0.5);
        const iconWidth = icon?.getBoundingClientRect().width ?? 16;
        const secondaryWidth = secondary?.getBoundingClientRect().width ?? 0;
        const fullFixed = iconWidth + secondaryWidth + padding + border + gap * (secondary ? 2 : 1);
        const min = iconWidth + secondaryWidth + padding + border + gap * (secondary ? 1 : 0);
        const maxWidth = pixels(style.maxWidth, Number.POSITIVE_INFINITY);
        const text = label.querySelector<HTMLElement>("[data-testid='overflow-fade-text']") ?? label;
        const labelWidth = Math.max(label.scrollWidth, text.scrollWidth);
        const full = Math.min(maxWidth, fullFixed + Math.max(0, labelWidth));
        measured.push({ kind, full, min: Math.min(full, min) });
      }
      const actualGap = pixels(getComputedStyle(row).columnGap, 8);
      // WP0 纯函数固定按 8px 计算；补回窄列 4px 与基准的差，避免边界误换行。
      const normalizedWidth = row.clientWidth + (8 - actualGap) * Math.max(0, measured.length - 1);
      const next = resolveCollapse(measured, normalizedWidth);
      setCollapse((current) => (sameCollapse(current, next) ? current : next));
    };

    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(row);
    for (const kind of kinds) {
      const button = capsulesRef.current.get(kind);
      if (button) observer?.observe(button);
    }
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [kindKey]);

  return { rowRef, setCapsuleRef, ...collapse };
}
