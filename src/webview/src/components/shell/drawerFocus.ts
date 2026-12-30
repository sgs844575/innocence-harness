import { useLayoutEffect, useReducer, useRef, type KeyboardEvent as ElementKeyEvent } from "react";

const blocked = "[hidden], [inert], [aria-hidden=true], .hidden, .invisible";
const visible = (node: HTMLElement) => !node.closest(blocked) && !node.matches(":disabled") &&
  node.checkVisibility?.({ visibilityProperty: true }) !== false;

/** 弹层先处理取消键；抽屉本身也使用对话框语义，须与内层区分。 */
export function canDismissDrawer(event: KeyboardEvent): boolean {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat || event.keyCode === 229) return false;
  return !Array.from(document.querySelectorAll<HTMLElement>('[data-pending-requests], [role="dialog"], [role="menu"]'))
    .some(node => !node.hasAttribute("data-shell-drawer") && !node.closest('[data-state="closed"], details:not([open])') && visible(node));
}

export function loopDrawerFocus(event: ElementKeyEvent<HTMLDivElement>) {
  const root = event.currentTarget;
  // 挂在抽屉外部的弹层也会冒泡键盘事件，保留其自身的焦点循环。
  if (event.key !== "Tab" || event.defaultPrevented || event.nativeEvent.isComposing ||
      event.ctrlKey || event.metaKey || event.altKey || !root.contains(event.target as Node)) return;
  const controls = Array.from(root.querySelectorAll<HTMLElement>(
    "button, input, select, textarea, a[href], summary, [tabindex]",
  )).filter(node => node.tabIndex >= 0 && visible(node));
  const first = controls[0];
  const last = controls.at(-1);
  if (event.target !== (event.shiftKey ? first : last) && controls.includes(event.target as HTMLElement)) return;
  event.preventDefault();
  (event.shiftKey ? last : first)?.focus();
}

const originSelector = "[data-testid=sidebar-agent], [data-testid=task-run-link], [data-capsule=activity], [data-testid=capsule-activity]";
const detailSelector = "[data-testid=sidebar-agent], [data-testid=task-run-link], [data-testid=subagent-open][data-agent-place=capsule]";

export const agentActivation = [
  originSelector, "[data-testid=sidebar-agent-toggle]", "[data-testid=sidebar-drawer-close]",
  "[data-capsule-pop=activity]", "[data-testid=capsule-pop-activity]", "[data-agent-place]",
  "[data-testid=subagent-dock]", "[data-testid=right-dock-close]",
].join(", ");

function restore(button: HTMLElement | null, toggle: HTMLElement | null) {
  if (button?.isConnected && visible(button)) {
    button.focus({ preventScroll: true });
    return;
  }
  // 运行完成、列表重排或更换布局后，按完整编号找回本会话或仍存活的原子项。
  const parent = button?.dataset.parentSessionId;
  if (parent) {
    const target = Array.from(document.querySelectorAll<HTMLButtonElement>("button[data-testid=sidebar-agent]"))
      .find(node => node.dataset.parentSessionId === parent && node.dataset.childId === button.dataset.childId && visible(node));
    const owner = target ?? Array.from(document.querySelectorAll<HTMLButtonElement>("button[data-sidebar-session-id]"))
      .find(node => node.dataset.sidebarSessionId === parent && visible(node));
    if (owner) {
      owner.focus();
      return;
    }
  }
  if (toggle && visible(toggle)) toggle.focus({ preventScroll: true });
}

/** 详情自行接收焦点。仅在抽屉初开且内层还未定位时给关闭按钮兜底。 */
export function useDrawerFocus(leftOpen: boolean, agentOpen: boolean, modalDock: boolean, dockOpen?: boolean) {
  const title = useRef<HTMLDivElement>(null);
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const origin = useRef<HTMLElement | null>(null);
  const [activation, navigate] = useReducer((count: number) => count + 1, 0);
  const wasLeft = useRef(false);
  const wasAgent = useRef(false);

  function rememberOrigin(target: EventTarget) {
    if (!(target instanceof Element) || right.current?.contains(target)) return;
    const opener = target.closest<HTMLElement>(originSelector);
    if (opener) origin.current = opener;
    else if (!agentOpen && !target.closest("[data-capsule-pop=activity], [data-testid=capsule-pop-activity]")) origin.current = null;
    if (target.closest(detailSelector)) navigate();
  }

  useLayoutEffect(() => {
    const active = document.activeElement;
    const toggle = title.current?.querySelector<HTMLElement>("button") ?? null;
    if (leftOpen && !wasLeft.current) {
      left.current?.querySelector<HTMLElement>("[data-testid=sidebar-drawer-close]")?.focus({ preventScroll: true });
    } else if (!leftOpen && wasLeft.current && !modalDock &&
               (active === document.body || left.current?.contains(active))) {
      restore(null, toggle);
    }
    wasLeft.current = leftOpen;

    if (agentOpen && (modalDock || origin.current) && !right.current?.contains(active) &&
        !active?.closest('[role="menu"], [role="dialog"]')) {
      const panel = right.current;
      // 同一详情再次打开时标题不会重新挂载，仍按已定位的父、子编号将焦点交给标题。
      const heading = panel?.querySelector<HTMLElement>("[data-testid=subagent-detail-title]");
      const entry = origin.current?.dataset;
      const matched = !entry?.parentSessionId || (entry.childId === heading?.dataset.childId &&
        entry.parentSessionId === heading?.closest<HTMLElement>("[data-session-id]")?.dataset.sessionId);
      const target = matched && heading ? heading : modalDock && (
        panel?.querySelector<HTMLElement>("[data-testid=subagent-archive-back]") ??
        panel?.querySelector<HTMLElement>("[data-testid=right-dock-close]") ??
        panel?.querySelector<HTMLElement>("button:not(:disabled)"));
      if (target) target.focus({ preventScroll: true });
    }
    if (!agentOpen && wasAgent.current) {
      if (!dockOpen && !leftOpen && (active === document.body || right.current?.contains(active))) {
        restore(origin.current, toggle);
      }
      origin.current = null;
    }
    wasAgent.current = agentOpen;
  }, [leftOpen, agentOpen, modalDock, dockOpen, activation]);
  return { title, left, right, rememberOrigin };
}
