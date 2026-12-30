import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const BOTTOM_THRESHOLD = 48;
const DASH_SEGMENTS = 9;

export interface TimelineScrollControls {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  pinned: boolean;
  pinnedRef: React.RefObject<boolean>;
  scrollFraction: number;
  onScroll: () => void;
  onScrollIntent: (event: React.WheelEvent<HTMLDivElement> | React.TouchEvent<HTMLDivElement>) => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLDivElement>) => void;
  onTouchStart: (event: React.TouchEvent<HTMLDivElement>) => void;
  onFocusCapture: (event: React.FocusEvent<HTMLDivElement>) => void;
  seekTo: (fraction: number) => void;
  scrollToBottom: (behavior: ScrollBehavior) => void;
  follow: (behavior?: ScrollBehavior) => void;
  locate: () => void;
}

function isScrollable(element: Element, deltaY: number): boolean {
  if (!(element instanceof HTMLElement)) return false;
  const overflowY = getComputedStyle(element).overflowY;
  if (overflowY !== "auto" && overflowY !== "scroll") return false;
  if (element.scrollHeight <= element.clientHeight) return false;
  return deltaY < 0 ? element.scrollTop > 0 : element.scrollTop + element.clientHeight < element.scrollHeight;
}

/** 内层仍可沿滚轮方向滚动时，本次事件由内层消费，不改变外层跟随意图。 */
export function wheelStartsNestedScroll(target: EventTarget | null, container: HTMLElement, deltaY: number): boolean {
  if (deltaY === 0 || !(target instanceof Element)) return false;
  for (let element: Element | null = target; element && element !== container; element = element.parentElement) {
    if (isScrollable(element, deltaY)) return true;
  }
  return false;
}

/** 滚动意图先于 React 提交写入 ref；尺寸观察与事件处理器只读取这一份当前状态。 */
export function useTimelineScroll(sessionId: string | undefined): TimelineScrollControls {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const pinnedRef = useRef(true);
  const [scrollFraction, setScrollFraction] = useState(0);
  const segmentRef = useRef(-1);
  const lastScrollTop = useRef(0);
  const touchY = useRef(0);
  const sessionRef = useRef(sessionId);

  const distanceFromBottom = useCallback(() => {
    const el = scrollRef.current;
    return el ? el.scrollHeight - el.scrollTop - el.clientHeight : 0;
  }, []);

  const syncPinned = useCallback((next: boolean) => {
    pinnedRef.current = next;
    setPinned(current => current === next ? current : next);
  }, []);

  const syncFraction = useCallback(() => {
    const el = scrollRef.current;
    const range = el ? el.scrollHeight - el.clientHeight : 0;
    const fraction = el && range > 0 ? Math.min(1, Math.max(0, el.scrollTop / range)) : 0;
    // 刻度只有九段；滚动时只有实际跨越档位才重渲染输入区。
    const segment = Math.round(fraction * (DASH_SEGMENTS - 1));
    if (segment === segmentRef.current) return;
    segmentRef.current = segment;
    setScrollFraction(fraction);
  }, []);

  const release = useCallback(() => {
    const el = scrollRef.current;
    if (el && el.scrollHeight > el.clientHeight && pinnedRef.current) syncPinned(false);
  }, [syncPinned]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const wentUp = el.scrollTop < lastScrollTop.current;
    lastScrollTop.current = el.scrollTop;
    if (wentUp && distanceFromBottom() >= BOTTOM_THRESHOLD) release();
    if (distanceFromBottom() < BOTTOM_THRESHOLD) syncPinned(true);
    syncFraction();
  }, [distanceFromBottom, release, syncFraction, syncPinned]);

  // 真实浏览器先触发滚轮，再于下一帧派发 scroll；此刻就必须阻止贴底。
  const onScrollIntent = useCallback((event: React.WheelEvent<HTMLDivElement> | React.TouchEvent<HTMLDivElement>) => {
    if (event.nativeEvent.defaultPrevented) return;
    if ("deltaY" in event) {
      if (event.deltaY < 0 && !wheelStartsNestedScroll(event.target, event.currentTarget, event.deltaY)) release();
      return;
    }
    const touch = event.changedTouches[0];
    if (touch && touch.clientY > touchY.current) release();
  }, [release]);

  const onTouchStart = useCallback((event: React.TouchEvent<HTMLDivElement>) => {
    const touch = event.touches[0];
    if (touch) touchY.current = touch.clientY;
  }, []);

  const onKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.target instanceof Element && event.target.closest(
      "input, textarea, select, [contenteditable='true'], [role='textbox'], [role='button'], [role='menuitem'], [role='tab'], [role='switch'], [role='combobox'], [role='slider'], [role='spinbutton']",
    )) return;
    const upward = event.key === "ArrowUp" || event.key === "PageUp" || (event.key === " " && event.shiftKey);
    const downward = event.key === "ArrowDown" || event.key === "PageDown" || event.key === "End" || (event.key === " " && !event.shiftKey);
    // 空格在原生激活元素上属于控件操作，方向键和翻页键仍按时间线滚动处理。
    if (event.key === " " && event.target instanceof Element && event.target.closest("button, a[href], summary")) return;
    if (upward) {
      if (event.currentTarget.scrollTop > 0) release();
    } else if (event.key === "Home") release();
    else if (downward && distanceFromBottom() < BOTTOM_THRESHOLD) syncPinned(true);
  }, [distanceFromBottom, release, syncPinned]);

  const onFocusCapture = useCallback((event: React.FocusEvent<HTMLDivElement>) => {
    if (event.target.closest('[data-row-key][data-located="true"], [data-testid="tool-row-file"]')) syncPinned(false);
  }, [syncPinned]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
  }, []);

  const follow = useCallback((behavior: ScrollBehavior = "auto") => {
    syncPinned(true);
    scrollToBottom(behavior);
  }, [scrollToBottom, syncPinned]);

  const seekTo = useCallback((fraction: number) => {
    const el = scrollRef.current;
    if (!el) return;
    if (fraction >= 1) {
      follow("smooth");
      return;
    }
    syncPinned(false);
    const range = el.scrollHeight - el.clientHeight;
    el.scrollTo({ top: fraction * range, behavior: "smooth" });
  }, [follow, syncPinned]);

  // 自动化定位与用户上滚都释放跟随；定位完成后按真实距离决定是否仍贴底。
  const locate = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    syncPinned(distanceFromBottom() < BOTTOM_THRESHOLD);
    syncFraction();
  }, [distanceFromBottom, syncFraction, syncPinned]);

  // 新会话重置意图；实际回底由主视图按原有的 smooth/auto 语义执行。
  useLayoutEffect(() => {
    if (sessionRef.current === sessionId) return;
    sessionRef.current = sessionId;
    lastScrollTop.current = 0;
    segmentRef.current = -1;
    syncPinned(true);
    setScrollFraction(0);
  }, [sessionId, syncPinned]);

  // 消息回底由主视图的消息副作用负责；这里只观察不改变 messages 引用的高度增长。
  useEffect(() => {
    const el = scrollRef.current;
    const column = el?.firstElementChild;
    if (!el || !column || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) scrollToBottom("auto");
      else syncFraction();
    });
    observer.observe(column);
    return () => observer.disconnect();
  }, [scrollToBottom, syncFraction]);

  return {
    scrollRef, pinned, pinnedRef, scrollFraction, onScroll, onScrollIntent,
    onKeyDown, onTouchStart, onFocusCapture, seekTo, scrollToBottom, follow, locate,
  };
}
