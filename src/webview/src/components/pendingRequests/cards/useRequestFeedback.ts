import { useLayoutEffect, useRef } from "react";

export function revealRequestPart(node?: HTMLElement | null) {
  node?.scrollIntoView?.({ behavior: "instant", block: "nearest", inline: "nearest" });
}

/** 提交后按钮禁用可能令焦点落空。仅处理原卡内发起的提交，不追随用户切到其他控件的焦点。 */
export function useRequestFeedback<T extends HTMLElement>(saving: boolean, failed: boolean) {
  const cardRef = useRef<T>(null);
  const origin = useRef<Element | null>(null);
  const begin = () => {
    const active = document.activeElement;
    origin.current = cardRef.current?.contains(active) ? active : null;
  };

  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card || !origin.current) return;
    const active = document.activeElement;
    if (active === document.body || (active === origin.current && active.matches(":disabled")))
      card.focus({ preventScroll: true });
    if (saving) return;
    if (failed && (document.activeElement === card || document.activeElement === origin.current))
      revealRequestPart(card.querySelector<HTMLElement>("[data-request-error]"));
    origin.current = null;
  }, [saving, failed]);

  return { cardRef, begin };
}
