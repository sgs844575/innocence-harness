import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

const BOTTOM_THRESHOLD = 48;
const DASH_SEGMENTS = 9;

export interface TimelineScrollControls {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  returnRowRef: React.RefObject<HTMLDivElement | null>;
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

function scrollBehavior(requested: ScrollBehavior): ScrollBehavior {
  return requested === "smooth" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ? "auto" : requested;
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
  const returnRowRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const pinnedRef = useRef(true);
  const [scrollFraction, setScrollFraction] = useState(0);
  const segmentRef = useRef(-1);
  const lastScrollTop = useRef(0);
  const seekingAway = useRef(false);
  const touchY = useRef(0);
  const sessionRef = useRef(sessionId);

  // 回底行暂占的高度仍属于完整视口。显隐时不移动正文，也不改变贴底阈值和九段刻度。
  const scrollRange = useCallback((el: HTMLElement) =>
    Math.max(0, el.scrollHeight - el.clientHeight - (returnRowRef.current?.offsetHeight ?? 0)), []);

  const distanceFromBottom = useCallback(() => {
    const el = scrollRef.current;
    return el ? scrollRange(el) - el.scrollTop : 0;
  }, [scrollRange]);

  const syncPinned = useCallback((next: boolean) => {
    if (next) seekingAway.current = false;
    pinnedRef.current = next;
    setPinned(current => current === next ? current : next);
  }, []);

  const syncFraction = useCallback(() => {
    const el = scrollRef.current;
    const range = el ? scrollRange(el) : 0;
    const fraction = el && range > 0 ? Math.min(1, Math.max(0, el.scrollTop / range)) : 0;
    // 刻度只有九段；滚动时只有实际跨越档位才重渲染输入区。
    const segment = Math.round(fraction * (DASH_SEGMENTS - 1));
    if (segment === segmentRef.current) return;
    segmentRef.current = segment;
    setScrollFraction(fraction);
  }, [scrollRange]);

  const release = useCallback(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current && scrollRange(el) > 0) syncPinned(false);
  }, [scrollRange, syncPinned]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const delta = el.scrollTop - lastScrollTop.current;
    lastScrollTop.current = el.scrollTop;
    const distance = distanceFromBottom();
    // 从底部平滑跳向上方刻度时，第一帧仍在贴底范围内。越过边界或反向后恢复常规判定。
    if (distance >= BOTTOM_THRESHOLD || delta > 0) seekingAway.current = false;
    if (delta < 0 && distance >= BOTTOM_THRESHOLD) release();
    if (distance < BOTTOM_THRESHOLD && !seekingAway.current) syncPinned(true);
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
    if (event.target.closest('[data-row-key][data-located="true"], [data-testid="tool-row-file"]')) release();
  }, [release]);

  const scrollToBottom = useCallback((behavior: ScrollBehavior) => {
    const el = scrollRef.current;
    if (!el) return;
    // 等待行收起会在浏览器派发滚动事件前缩短正文，按本次实际位置继续跟随。
    lastScrollTop.current = el.scrollTop;
    el.scrollTo({ top: el.scrollHeight, behavior: scrollBehavior(behavior) });
  }, []);

  const follow = useCallback((behavior: ScrollBehavior = "auto") => {
    syncPinned(true);
    scrollToBottom(behavior);
  }, [scrollToBottom, syncPinned]);

  const seekTo = useCallback((fraction: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const range = scrollRange(el);
    if (!range || fraction >= 1) {
      follow("smooth");
      return;
    }
    syncPinned(false);
    const top = fraction * range;
    lastScrollTop.current = el.scrollTop;
    seekingAway.current = top < el.scrollTop && range - top >= BOTTOM_THRESHOLD;
    el.scrollTo({ top, behavior: scrollBehavior("smooth") });
  }, [follow, scrollRange, syncPinned]);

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

  // 正文折叠或仅窗口变高都可能消除滚动范围。单独的视口变化不能打断平滑回底。
  useEffect(() => {
    const el = scrollRef.current;
    const column = el?.firstElementChild;
    if (!el || !column || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      if (pinnedRef.current) {
        if (entries.some(entry => entry.target === column)) scrollToBottom("auto");
      } else {
        if (scrollRange(el) === 0) syncPinned(true);
        syncFraction();
      }
    });
    observer.observe(column);
    observer.observe(el);
    return () => observer.disconnect();
  }, [scrollRange, scrollToBottom, syncFraction, syncPinned]);

  return {
    scrollRef, returnRowRef, pinned, pinnedRef, scrollFraction, onScroll, onScrollIntent,
    onKeyDown, onTouchStart, onFocusCapture, seekTo, scrollToBottom, follow, locate,
  };
}
