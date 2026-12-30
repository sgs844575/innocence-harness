// 应用外壳：顶栏 + 侧栏列（264px，可折叠消失）+ 主区（chat/settings/automation）。
// 视图切换与 Ctrl+K / Ctrl+N / Ctrl+O 快捷键归这里；内容节点由 App 注入。
// 侧栏开合随 uiState 持久化——重启后保持上次关闭时的折叠状态。
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ElementKeyEvent } from "react";
import { loadUiState, patchUiState } from "../state/uiState";
import { isDockDrawer } from "../state/shellLayout";
import { useActivationPointer, useHeldActivation } from "./ui/useActivationGuard";

export type ShellView = "chat" | "settings" | "automation" | "workbench";

export interface AppShellNav {
  view: ShellView;
  sidebarOpen: boolean;
  toggleSidebar: () => void;
  openSettings: () => void;
  openAutomation: () => void;
  backToChat: () => void;
}

interface Props {
  titleBar: (nav: AppShellNav) => React.ReactNode;
  sidebar: React.ReactNode | ((dismiss: () => void) => React.ReactNode);
  main: (nav: AppShellNav) => React.ReactNode;
  /** Ctrl+N 新建任务（App 层接线到 newSession）。 */
  onNewSession: () => void;
  /** Ctrl+K 打开搜索。 */
  onOpenSearch: () => void;
  /** Ctrl+O 打开工作区（顶栏应用菜单同款动作）；缺省 = 快捷键不生效。 */
  onOpenWorkspace?: () => void;
  /** 受控视图（缺省内部状态）；设置页/自动化页入口由 App 驱动。 */
  view?: ShellView;
  onViewChange?: (view: ShellView) => void;
  /** 右侧 dock 内容（子代理面板等）；缺省不渲染。 */
  dock?: React.ReactNode;
  /** dock 开合（宽度裁剪动画与侧栏同模式）。 */
  dockOpen?: boolean;
  /** 只在“更改”页传入。并排模式及其他停靠页仍允许操作主区。 */
  onCloseReviewDrawer?: () => void;
  /** 从待处理清单打开的辅助抽屉同样限制背景交互。 */
  onCloseRequestDrawer?: () => void;
  /** dock 宽度（拖拽可调）；缺省 340。 */
  dockWidth?: number;
  /** 拖拽调宽期间 = 关闭宽度过渡（跟随指针，不留动画残影）。 */
  dockResizing?: boolean;
  /** 搜索对话框等浮层节点。 */
  overlay?: React.ReactNode;
  /** 错误提示 toast（4s 自动消失由 App 管理）。 */
  toast?: string | null;
}

function loopReviewFocus(event: ElementKeyEvent<HTMLDivElement>) {
  const root = event.currentTarget;
  // 挂在抽屉外部的弹层也会冒泡键盘事件，保留其自身的焦点循环。
  if (event.key !== "Tab" || event.defaultPrevented || event.nativeEvent.isComposing ||
      event.ctrlKey || event.metaKey || event.altKey || !root.contains(event.target as Node)) return;
  const controls = Array.from(root.querySelectorAll<HTMLElement>(
    "button, input, select, textarea, a[href], summary, [tabindex]",
  )).filter((node) => node.tabIndex >= 0 && !node.matches(":disabled") &&
    !node.closest("[hidden], [inert], [aria-hidden=true], .hidden, .invisible") &&
    node.checkVisibility?.({ visibilityProperty: true }) !== false);
  const first = controls[0];
  const last = controls.at(-1);
  if (event.target !== (event.shiftKey ? first : last) && controls.includes(event.target as HTMLElement)) return;
  event.preventDefault();
  (event.shiftKey ? last : first)?.focus();
}

export function AppShell({
  titleBar, sidebar, main, onNewSession, onOpenSearch, onOpenWorkspace, view: controlledView,
  onViewChange, dock, dockOpen, onCloseReviewDrawer, onCloseRequestDrawer, dockWidth = 340, dockResizing = false, overlay, toast,
}: Props): React.JSX.Element {
  const [uncontrolledView, setUncontrolledView] = useState<ShellView>("chat");
  const view = controlledView ?? uncontrolledView;
  const guardClick = useActivationPointer();
  const guardKey = useHeldActivation();
  const guardActivation = (target: EventTarget) =>
    view === "automation" || (target instanceof Element && !!target.closest("[data-budget-dialog], [data-budget-action], [data-hook-clear], [data-hook-clear-action], [data-pending-requests], [data-pending-overlay], [data-pending-entry], [data-request-id], [data-testid=pending-request-back], [data-testid=pending-connection-back], [data-connection-retry], [data-connection-request], [data-instruction-dialog], [data-instruction-action]"));
  const changeView = useCallback(
    (next: ShellView) => {
      onViewChange?.(next);
      if (controlledView === undefined) setUncontrolledView(next);
    },
    [controlledView, onViewChange],
  );
  // 窄窗口默认收起，点击原有开关临时展开，不改变宽窗口偏好。
  const [pinnedOpen, setPinnedOpen] = useState(() => loadUiState().sidebarOpen);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [narrow, setNarrow] = useState(() => window.innerWidth <= 760);
  const sidebarOpen = narrow ? drawerOpen : pinnedOpen;
  const trigger = useRef<HTMLElement | null>(null);
  const dismiss = useCallback(() => {
    if (!drawerOpen) return;
    setDrawerOpen(false);
    trigger.current?.focus();
  }, [drawerOpen]);
  useEffect(() => {
    patchUiState({ sidebarOpen: pinnedOpen });
  }, [pinnedOpen]);

  // 视口 ≤1084 时右侧面板改为覆盖抽屉；侧栏开合不改变这个平铺断点。
  const [dockDrawer, setDockDrawer] = useState(() => isDockDrawer(window.innerWidth));
  const closeDrawer = onCloseRequestDrawer ?? onCloseReviewDrawer;
  const reviewDrawer = dockDrawer && dockOpen === true && dock !== undefined && !!closeDrawer;
  const drawer = useRef<HTMLDivElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const root = drawer.current;
    if (!reviewDrawer || !root) {
      const previous = returnTo.current;
      returnTo.current = null;
      if (!dockOpen && previous?.isConnected && !previous.closest("[inert]") &&
          !document.activeElement?.closest("[data-request-id][data-located=true]")) previous.focus({ preventScroll: true });
      return;
    }
    setDrawerOpen(false);
    const active = document.activeElement;
    // 聊天入口已定位的轮次或文件优先。顶栏直接打开时才需要后备焦点。
    if (root.contains(active) || active?.closest('[role="dialog"], [role="menu"]')) return;
    if (active instanceof HTMLElement) returnTo.current = active;
    root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], button:not(:disabled)')?.focus({ preventScroll: true });
  }, [reviewDrawer, dockOpen]);
  useEffect(() => {
    const onResize = (): void => {
      setDockDrawer(isDockDrawer(window.innerWidth));
      setNarrow(window.innerWidth <= 760);
      if (window.innerWidth > 760) setDrawerOpen(false);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const backToChat = useCallback(() => changeView("chat"), [changeView]);
  const openSettings = useCallback(() => changeView("settings"), [changeView]);
  const openAutomation = useCallback(() => changeView("automation"), [changeView]);
  const toggleSidebar = useCallback(() => {
    if (reviewDrawer) closeDrawer?.();
    if (narrow) {
      if (!drawerOpen) trigger.current = document.activeElement as HTMLElement | null;
      setDrawerOpen((value) => !value);
    } else {
      setPinnedOpen((value) => !value);
    }
  }, [drawerOpen, narrow, reviewDrawer, closeDrawer]);

  const nav: AppShellNav = { view, sidebarOpen, toggleSidebar, openSettings, openAutomation, backToChat };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && reviewDrawer && onCloseRequestDrawer && !event.defaultPrevented &&
          !event.isComposing && !event.repeat && event.keyCode !== 229 &&
          !Array.from(document.querySelectorAll<HTMLElement>('[data-pending-requests], [role="dialog"], [role="menu"]'))
            .some(node => !node.closest('[hidden], [inert], [aria-hidden=true], [data-state="closed"], .hidden') &&
              node.checkVisibility?.({ visibilityProperty: true }) !== false)) {
        event.preventDefault();
        onCloseRequestDrawer();
        return;
      }
      if (event.key === "Escape" && drawerOpen && !event.defaultPrevented) {
        event.preventDefault();
        dismiss();
        return;
      }
      if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.metaKey)) return;
      const key = event.key.toLowerCase();
      if (["k", "n", "o"].includes(key) && document.querySelector("[data-budget-dialog], [data-hook-clear], [data-pending-requests], [data-instruction-dialog]")) {
        event.preventDefault();
        return;
      }
      if (key === "k") {
        event.preventDefault();
        onOpenSearch();
      } else if (key === "n") {
        event.preventDefault();
        // 受控模式由宿主统一确认切页和新建，避免放弃草稿前先清空当前会话。
        if (controlledView === undefined) backToChat();
        onNewSession();
      } else if (key === "o" && onOpenWorkspace) {
        event.preventDefault();
        onOpenWorkspace();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [backToChat, controlledView, dismiss, drawerOpen, onNewSession, onOpenSearch, onOpenWorkspace, reviewDrawer, onCloseRequestDrawer]);

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-(--color-sidebar) text-(--color-foreground)"
      onClickCapture={(event) => { if (guardActivation(event.target)) guardClick(event); }}
      onKeyDownCapture={(event) => { if (guardActivation(event.target)) guardKey(event); }}>
      {titleBar(nav)}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {/* 侧栏与页面同为灰色（无描边）；主区带发丝描边、左侧上下两个圆角浮起。
            内层固定 264px：宽度动画只裁剪、不重排（重排会在动画中挤压文字变形）。 */}
        {drawerOpen && <div aria-hidden className="absolute inset-0 z-40" onClick={dismiss} />}
        <div
          inert={!sidebarOpen || reviewDrawer}
          className={`shrink-0 overflow-hidden transition-[width] duration-(--duration-fast) ease-(--ease-smooth-out) motion-reduce:transition-none ${
            drawerOpen
              ? "absolute inset-y-0 left-0 z-50 w-(--layout-sidebar-width) bg-(--color-sidebar) shadow-(--shadow-pop)"
              : sidebarOpen ? "w-(--layout-sidebar-width) [@media(max-width:760px)]:w-0" : "w-0"
          }`}
        >
          <div className="h-full w-(--layout-sidebar-width)">{typeof sidebar === "function" ? sidebar(dismiss) : sidebar}</div>
        </div>
        <main
          inert={drawerOpen || reviewDrawer}
          className={`relative flex min-w-0 flex-1 flex-col overflow-hidden bg-(--color-background) transition-[border-radius] duration-(--duration-fast) ease-(--ease-smooth-out) motion-reduce:transition-none ${
            sidebarOpen
              ? "rounded-bl-(--radius-shell) border-x-[length:var(--layout-frame-border-width)] border-b-[length:var(--layout-frame-border-width)] border-(--color-border) shadow-(--shadow-frame) [@media(max-width:760px)]:rounded-none [@media(max-width:760px)]:border-0 [@media(max-width:760px)]:shadow-none"
              : "rounded-none border-0 shadow-none"
          }`}
        >
          {main(nav)}
        </main>
        {reviewDrawer && <div
          data-testid="review-drawer-shade" data-pending-overlay={onCloseRequestDrawer ? "" : undefined} aria-hidden="true" onClick={closeDrawer}
          className="absolute inset-0 z-40 bg-[color-mix(in_srgb,var(--color-shadow)_20%,transparent)]"
        />}
        {/* 右侧 dock：宽视口与侧栏同模式只裁剪内层；窄视口覆盖主区并从右缘滑出。 */}
        {dock !== undefined && (dockDrawer ? (
          <div
            data-testid="dock-drawer"
            ref={drawer}
            onKeyDown={reviewDrawer ? loopReviewFocus : undefined}
            data-state={dockOpen ? "open" : "closed"}
            aria-hidden={!dockOpen}
            inert={!dockOpen}
            style={{ width: dockWidth }}
            className={`drawer-in absolute inset-y-0 right-0 z-40 max-w-full overflow-hidden shadow-(--shadow-pop) transition-transform duration-(--duration-fast) ease-(--ease-smooth-out) motion-reduce:transition-none ${
              dockOpen ? "translate-x-0" : "pointer-events-none translate-x-full"
            }`}
          >
            <div className={reviewDrawer ? "h-full max-w-full" : "h-full"} style={{ width: dockWidth }}>{dock}</div>
          </div>
        ) : (
          <div
            aria-hidden={!dockOpen}
            inert={!dockOpen}
            style={{ width: dockOpen ? dockWidth : 0 }}
            className={`shrink-0 overflow-hidden ${
              dockResizing ? "" : "transition-[width] duration-(--duration-fast) ease-(--ease-smooth-out) motion-reduce:transition-none"
            }`}
          >
            <div className="h-full" style={{ width: dockWidth }}>{dock}</div>
          </div>
        ))}
      </div>
      {overlay}
      {toast && (
        <div
          role="alert"
          className="toast-in fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-full border border-(--color-border) bg-(--color-popup) px-4 py-2 shadow-(--shadow-pop)"
        >
          {toast}
        </div>
      )}
    </div>
  );
}
