// 应用外壳：顶栏 + 侧栏列（264px，可折叠消失）+ 主区（chat/settings/automation）。
// 视图切换与 Ctrl+K / Ctrl+N / Ctrl+O 快捷键归这里；内容节点由 App 注入。
// 侧栏开合随 uiState 持久化——重启后保持上次关闭时的折叠状态。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { loadUiState, patchUiState } from "../state/uiState";
import { isDockDrawer } from "../state/shellLayout";
import { useActivationPointer, useHeldActivation } from "./ui/useActivationGuard";
import { agentActivation, canDismissDrawer, loopDrawerFocus, useDrawerFocus } from "./shell/drawerFocus";
import { SidebarDrawerHeader } from "./shell/SidebarDrawerHeader";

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
  t?: (key: string) => string;
  titleBar: (nav: AppShellNav) => React.ReactNode;
  sidebar: React.ReactNode | ((dismiss: () => void) => React.ReactNode);
  main: (nav: AppShellNav) => React.ReactNode;
  /** Ctrl+N 新建任务（App 层接线到 newSession）。 */
  onNewSession: () => void;
  /** Ctrl+K 打开搜索。 */
  onOpenSearch: (dismissSidebar: () => void) => void;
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
  /** 子代理页在窄窗使用互斥抽屉；详情和归档先处理取消键。 */
  onCloseAgentDrawer?: () => void;
  /** dock 宽度（拖拽可调）；缺省 340。 */
  dockWidth?: number;
  /** 拖拽调宽期间 = 关闭宽度过渡（跟随指针，不留动画残影）。 */
  dockResizing?: boolean;
  /** 搜索对话框等浮层节点。 */
  overlay?: React.ReactNode;
  /** 错误提示 toast（4s 自动消失由 App 管理）。 */
  toast?: string | null;
}

export function AppShell({
  t = key => key, titleBar, sidebar, main, onNewSession, onOpenSearch, onOpenWorkspace, view: controlledView,
  onViewChange, dock, dockOpen, onCloseReviewDrawer, onCloseRequestDrawer, onCloseAgentDrawer,
  dockWidth = 340, dockResizing = false, overlay, toast,
}: Props): React.JSX.Element {
  const [uncontrolledView, setUncontrolledView] = useState<ShellView>("chat");
  const view = controlledView ?? uncontrolledView;
  const guardClick = useActivationPointer();
  const guardKey = useHeldActivation();
  const guardActivation = (target: EventTarget) =>
    view === "automation" || (target instanceof Element && !!target.closest(agentActivation + ", [data-budget-dialog], [data-budget-action], [data-hook-clear], [data-hook-clear-action], [data-pending-requests], [data-pending-overlay], [data-pending-entry], [data-request-id], [data-testid=pending-request-back], [data-testid=pending-connection-back], [data-connection-retry], [data-connection-request], [data-instruction-dialog], [data-instruction-action]"));
  const changeView = useCallback(
    (next: ShellView) => {
      onViewChange?.(next);
      if (controlledView === undefined) setUncontrolledView(next);
    },
    [controlledView, onViewChange],
  );
  // 窄窗口默认收起，点击原有开关临时展开，不改变宽窗口偏好。
  const [pinnedOpen, setPinnedOpen] = useState(() => loadUiState().sidebarOpen);
  const [leftRequested, setDrawerOpen] = useState(false);
  const [narrow, setNarrow] = useState(() => window.innerWidth <= 760);
  const dismiss = useCallback(() => setDrawerOpen(false), []);
  useEffect(() => {
    patchUiState({ sidebarOpen: pinnedOpen });
  }, [pinnedOpen]);

  // 视口 ≤1084 时右侧面板改为覆盖抽屉；侧栏开合不改变这个平铺断点。
  const [dockDrawer, setDockDrawer] = useState(() => isDockDrawer(window.innerWidth));
  const closeDrawer = onCloseRequestDrawer ?? onCloseReviewDrawer;
  const reviewDrawer = dockDrawer && dockOpen === true && dock !== undefined && !!closeDrawer;
  const agentOpen = !closeDrawer && dockOpen === true && dock !== undefined && !!onCloseAgentDrawer;
  const agentDrawer = dockDrawer && agentOpen;
  const modalDock = reviewDrawer || agentDrawer;
  const drawerOpen = leftRequested && narrow && !modalDock;
  const sidebarOpen = narrow ? drawerOpen : pinnedOpen;
  const { title, left, right: drawer, rememberOrigin } = useDrawerFocus(drawerOpen, agentOpen, modalDock, dockOpen);
  const returnTo = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (modalDock) dismiss();
  }, [modalDock, dismiss]);
  useLayoutEffect(() => {
    const root = drawer.current;
    if (!reviewDrawer || !root) {
      const previous = returnTo.current;
      returnTo.current = null;
      if (!dockOpen && previous?.isConnected && !previous.closest("[inert]") &&
          !document.activeElement?.closest("[data-request-id][data-located=true]")) previous.focus({ preventScroll: true });
      return;
    }
    const active = document.activeElement;
    // 聊天入口已定位的轮次或文件优先。顶栏直接打开时才需要后备焦点。
    if (root.contains(active) || active?.closest('[role="dialog"], [role="menu"]')) return;
    if (active instanceof HTMLElement) returnTo.current = active;
    root.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], button:not(:disabled)')?.focus({ preventScroll: true });
  }, [reviewDrawer, dockOpen, drawer]);
  useEffect(() => {
    const onResize = (): void => {
      const panel = left.current;
      if (window.innerWidth <= 760 && panel && !panel.hasAttribute("data-shell-drawer") &&
          panel.contains(document.activeElement)) {
        title.current?.querySelector("button")?.focus({ preventScroll: true });
      }
      setDockDrawer(isDockDrawer(window.innerWidth));
      setNarrow(window.innerWidth <= 760);
      if (window.innerWidth > 760) setDrawerOpen(false);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [left, title]);

  const backToChat = useCallback(() => changeView("chat"), [changeView]);
  const openSettings = useCallback(() => changeView("settings"), [changeView]);
  const openAutomation = useCallback(() => changeView("automation"), [changeView]);
  const toggleSidebar = useCallback(() => {
    if (modalDock) (closeDrawer ?? onCloseAgentDrawer)?.();
    if (narrow) {
      setDrawerOpen((value) => !value);
    } else {
      setPinnedOpen((value) => !value);
    }
  }, [narrow, modalDock, closeDrawer, onCloseAgentDrawer]);

  const nav: AppShellNav = { view, sidebarOpen, toggleSidebar, openSettings, openAutomation, backToChat };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const escape = drawerOpen ? dismiss : reviewDrawer ? onCloseRequestDrawer :
        agentOpen && (agentDrawer || (event.target instanceof Node && drawer.current?.contains(event.target))) ? onCloseAgentDrawer : undefined;
      if (escape && canDismissDrawer(event)) {
        event.preventDefault();
        escape();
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
        onOpenSearch(dismiss);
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
  }, [backToChat, controlledView, dismiss, drawerOpen, onNewSession, onOpenSearch, onOpenWorkspace,
    reviewDrawer, onCloseRequestDrawer, agentOpen, agentDrawer, onCloseAgentDrawer, drawer]);

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-(--color-sidebar) text-(--color-foreground)"
      onClickCapture={(event) => {
        if (event.detail > 1 && event.target instanceof Element && event.target.closest("button")?.closest(agentActivation)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        rememberOrigin(event.target);
        if (guardActivation(event.target)) guardClick(event);
      }}
      onKeyDownCapture={(event) => { if (guardActivation(event.target)) guardKey(event); }}>
      <div ref={title} className="contents" inert={drawerOpen || agentDrawer}>{titleBar(nav)}</div>
      <div className={drawerOpen ? "flex min-h-0 flex-1" : "relative flex min-h-0 flex-1 overflow-hidden"}>
        {/* 侧栏与页面同为灰色（无描边）；主区带发丝描边、左侧上下两个圆角浮起。
            内层固定 264px：宽度动画只裁剪、不重排（重排会在动画中挤压文字变形）。 */}
        {drawerOpen && <div data-testid="sidebar-drawer-shade" aria-hidden
          className="app-no-drag absolute inset-0 z-40 bg-(--color-markdown-table-backdrop)"
          onClickCapture={guardClick} onClick={dismiss} />}
        <div
          ref={left}
          inert={!sidebarOpen || modalDock}
          {...(drawerOpen && {
            "data-testid": "sidebar-drawer", "data-shell-drawer": "sidebar",
            role: "dialog", "aria-label": t("subagent.navOpen"), "aria-modal": true, onKeyDown: loopDrawerFocus,
          })}
          className={`shrink-0 overflow-hidden ${
            narrow ? "" : "transition-[width] duration-(--duration-fast) ease-(--ease-smooth-out) motion-reduce:transition-none"
          } ${
            drawerOpen
              ? "sidebar-drawer app-no-drag absolute inset-y-0 left-0 z-50 flex w-(--layout-sidebar-width) flex-col bg-(--color-sidebar) shadow-(--shadow-pop)"
              : sidebarOpen ? "w-(--layout-sidebar-width) [@media(max-width:760px)]:w-0" : "w-0"
          }`}
        >
          {drawerOpen && <SidebarDrawerHeader t={t} dismiss={dismiss} />}
          <div className="h-full min-h-0 w-(--layout-sidebar-width)">{typeof sidebar === "function" ? sidebar(dismiss) : sidebar}</div>
        </div>
        <main
          inert={drawerOpen || modalDock}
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
        {agentDrawer && <div data-testid="agent-drawer-shade" aria-hidden
          className="app-no-drag fixed inset-0 z-40 bg-(--color-markdown-table-backdrop)"
          onClickCapture={guardClick} onClick={onCloseAgentDrawer}
        />}
        {/* 右侧 dock：宽视口与侧栏同模式只裁剪内层；窄视口覆盖主区并从右缘滑出。 */}
        {dock !== undefined && (dockDrawer ? (
          <div
            data-testid="dock-drawer"
            ref={drawer}
            onKeyDown={modalDock ? loopDrawerFocus : undefined}
            {...(agentDrawer && {
              "data-shell-drawer": "agents", role: "dialog", "aria-modal": true, "aria-label": t("subagent.agents"),
            })}
            data-state={dockOpen ? "open" : "closed"}
            aria-hidden={!dockOpen || drawerOpen}
            inert={!dockOpen || drawerOpen}
            hidden={drawerOpen}
            style={{ width: dockWidth }}
            className={`drawer-in absolute inset-y-0 right-0 z-40 max-w-full overflow-hidden shadow-(--shadow-pop) transition-transform duration-(--duration-fast) ease-(--ease-smooth-out) motion-reduce:transition-none ${
              dockOpen ? "translate-x-0" : "pointer-events-none translate-x-full"
            }`}
          >
            <div className={modalDock ? "h-full max-w-full" : "h-full"} style={{ width: dockWidth }}>{dock}</div>
          </div>
        ) : (
          <div
            ref={drawer}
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
