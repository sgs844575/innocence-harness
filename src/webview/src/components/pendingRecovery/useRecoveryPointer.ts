import { useLayoutEffect, useRef, type MouseEvent as Activation } from "react";

/** 恢复按钮可能在第二击前消失。只拦截同一串连击，新的单击、键盘和窗口切换均解除保护。 */
export function useRecoveryPointer() {
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);
  return (event: Activation<HTMLElement>) => {
    if (event.detail !== 1 || event.button !== 0 || !(event.target instanceof Element) ||
        (event.target !== event.currentTarget && !event.target.closest("button"))) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const options = { capture: true, signal: controller.signal };
    const release = () => controller.abort();
    const guard = (next: MouseEvent) => {
      if (next.detail <= 1 || next.button !== 0) {
        if (next.type !== "mouseup") release();
        return;
      }
      next.preventDefault();
      next.stopPropagation();
    };
    window.addEventListener("mousedown", guard, options);
    window.addEventListener("mouseup", guard, options);
    window.addEventListener("click", guard, options);
    window.addEventListener("dblclick", guard, options);
    window.addEventListener("keydown", release, options);
    window.addEventListener("blur", release, { signal: controller.signal });
  };
}
