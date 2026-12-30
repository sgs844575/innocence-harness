import { useLayoutEffect, useRef, type KeyboardEvent, type RefObject, type MouseEvent as Activation } from "react";

/** 触发按钮可能在第二击前消失。只拦截同一串连击，新的单击、键盘和窗口切换均解除保护。 */
export function useActivationPointer() {
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);
  return (event: Activation<HTMLElement>) => {
    if (event.detail !== 1 || event.button !== 0 || !(event.target instanceof Element) ||
        (event.target !== event.currentTarget && !event.target.closest("button, [data-pending-overlay], [data-hook-clear], [data-instruction-dialog]"))) return;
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

/** 只拦截随同一次按键转移到新控件的连发。可限定仅保护指定输入框。 */
export function useHeldActivation(input?: RefObject<HTMLElement | null>) {
  const held = useRef(new Map<string, AbortController>());
  useLayoutEffect(() => () => {
    for (const controller of held.current.values()) controller.abort();
    held.current.clear();
  }, []);
  return (event: KeyboardEvent<HTMLElement>) => {
    const { key } = event;
    const search = !input && key === "Enter" && event.target instanceof HTMLInputElement && event.target.closest('[role="dialog"]');
    if ((key !== "Enter" && key !== " ") || (!search && !(event.target instanceof HTMLButtonElement)) ||
        event.nativeEvent.isComposing || event.defaultPrevented) return;
    if (event.repeat) return event.preventDefault();
    held.current.get(key)?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    held.current.set(key, controller);
    const release = () => {
      controller.abort();
      held.current.delete(key);
    };
    window.addEventListener("blur", release, { signal });
    window.addEventListener("keyup", (event) => {
      if (event.key === key) release();
    }, { signal, capture: true });
    window.addEventListener("keydown", (event) => {
      if (event.key !== key) return;
      if (!event.repeat) return release();
      if (!input || event.target === input.current) {
        event.preventDefault();
        event.stopPropagation();
      }
    }, { signal, capture: true });
  };
}
