import { useLayoutEffect, useRef, useState } from "react";

/** 外层说明和内部长文本需各自能用键盘滚动。内容放得下时不增加停靠点。 */
export function useScrollRegion<T extends HTMLElement>(locked: boolean, content: unknown) {
  const ref = useRef<T>(null);
  const [overflow, setOverflow] = useState(false);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const measure = () => setOverflow(element.scrollHeight > element.clientHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    return () => observer.disconnect();
  }, [content]);
  return { ref, tabIndex: locked ? -1 : overflow ? 0 : undefined };
}
