// App 组装层：settings/sessions/chat/sidebar 状态接线，外壳三视图
// （chat/settings/automation）+ 搜索浮层 + 错误 toast。
import { startSkillCreation } from "./state/skillCreation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AppInfo, InnocenceCodeApi, ReviewFileEntry, ThemeMode } from "../../shared/ipc";
import type { HarnessSettingsPatch } from "../../shared/settingsPatch";
import { api, hasBridge } from "./lib/ipc";
import { createT } from "./lib/i18n";
import { applyTheme } from "./lib/theme";
import { AppShell } from "./components/AppShell";
import { TitleBar } from "./components/TitleBar";
import { TitleBarCommitButton } from "./components/TitleBarCommitButton";
import { WorkspaceEditorLauncher } from "./components/EditorLauncher";
import { Sidebar } from "./components/Sidebar";
import { Landing } from "./components/Landing";
import { ChatView } from "./components/ChatView";
import { SettingsView, type SettingsSection } from "./components/SettingsView";
import { useProviderEditor } from "./components/settings/useProviderKeyDraft";
import { SettingsSidebar } from "./components/SettingsSidebar";
import { useAutomationNavigation } from "./components/automation/navigation/useAutomationNavigation";
import { AutomationTaskReview } from "./components/automation/history/AutomationTaskReview";
import { useGuardedView } from "./components/automation/navigation/useGuardedView";
import { PendingCardContext } from "./components/pendingRequests/context";
import { useConnectionReturn } from "./components/pendingRequests/useConnectionReturn";
import { usePendingSurface } from "./components/pendingRequests/usePendingSurface";
import { QuestionDraftProvider } from "./components/pendingRequests/cards/QuestionDraftProvider";
import { AutomationView } from "./components/AutomationView";
import { WorkbenchView } from "./components/workbench/WorkbenchView";
import { SearchDialog } from "./components/SearchDialog";
import { useSessionSearch } from "./state/useSessionSearch";
import { FileWriteProvider } from "./state/fileWrites";
import { isDockDrawer } from "./state/shellLayout";
import { ShortcutContext, useShortcutPreferences } from "./state/shortcuts";
import { shortcutBlocked } from "./state/shortcutRouting";
import { useSessionDeletion, useSessions, projectName } from "./state/useSessions";
import { useChatStream } from "./state/useChatStream";
import { usePermissionRequestLifecycle } from "./state/permissionRequestLifecycle";
import { useSettings, type SettingsController } from "./state/useSettings";
import { useAppSessionCost } from "./state/useAppSessionCost";
import { createComposerDrafts } from "./state/composerDrafts";
import { useSessionFork } from "./state/useSessionFork";
import { ForkNotice } from "./components/chat/ForkNotice";
import { useTerminalFont } from "./state/useTerminalFont";
import { useSidebarState } from "./state/useSidebarState";
import { useArchivedSessionGuard } from "./state/useArchivedSessionGuard";
import { loadUiState, patchUiState } from "./state/uiState";
import { useSubagentSurface } from "./state/useSubagentSurface";
import { TaskRunProvider } from "./components/chat/TaskRunLink";
import { useProjectChanges } from "./state/useProjectChanges";
import { finishedThisTurn, type CapsuleInput } from "./state/capsuleRow";
import type { PrimaryDockTab } from "./components/capsule/CapsuleRow";
import { RightDock } from "./components/RightDock";
import { clampDockWidth, DEFAULT_DOCK_WIDTH, type DockTabInstance, type DockTabKind } from "./state/dockTabs";
import { AuxChatView } from "./components/AuxChatView";
import { ReviewView } from "./components/ReviewView";
import { TurnReviewPanel } from "./components/turnReview/TurnReviewPanel";
import { loadTurnReview, useTurnReview } from "./state/useTurnReview";
import { DockTerminalView } from "./components/DockTerminalView";
import { TerminalPanel } from "./components/TerminalPanel";
import { BrowserView } from "./components/BrowserView";
import { BrowserAccess } from "./components/settings/BrowserAccess";
import { ModelRatesDialog } from "./components/settings/ModelRatesDialog";
import { useDockFiles } from "./state/useDockFiles";
import { latestTodos } from "./components/chat/toolRows";
import { useRunDisplay } from "./state/useRunDisplay";
import { useLandingInput } from "./components/landing/useLandingInput";
import { BranchPicker } from "./components/BranchPicker";
import { GitGraphDialog } from "./components/GitGraphDialog";
import { useAppUpdates } from "./state/useAppUpdates";
import { AppMenu } from "./components/AppMenu";
import { BudgetProvider } from "./components/budget/state/BudgetProvider";
import { ActiveRateContext, activeRates } from "./components/budget/chat/activeRates";
import { useBudgetMenu } from "./components/budget/useBudgetMenu";
import { CallTraceDialog } from "./components/CallTraceDialog";
import { OnboardingDialog, type OnboardingChoice } from "./components/onboarding/OnboardingDialog";
import type { TitleBarMenuItem } from "./components/TitleBar";
import { useCodeAppearance } from "./components/chat/useTimelineOptions";

const APP_NAME = "InnocenceHarness";
/** 「…」菜单「反馈问题」入口。 */
const ISSUES_URL = "https://github.com/sgs844575/innocence-harness/issues";

type GitChanges = NonNullable<Awaited<ReturnType<InnocenceCodeApi["workspaceGitChanges"]>>>;

interface SessionGitState {
  root: string;
  branch: string | null;
  changes?: GitChanges;
}

interface ReviewFilesState {
  root: string;
  loaded: boolean;
  files: ReviewFileEntry[];
}

/** 两个审查作用域按路径合并；同路径增删数相加，修改时间取最新。 */
function mergeReviewFiles(
  unstaged: readonly ReviewFileEntry[],
  staged: readonly ReviewFileEntry[],
): ReviewFileEntry[] {
  const byPath = new Map<string, ReviewFileEntry>();
  for (const file of [...unstaged, ...staged]) {
    const existing = byPath.get(file.path);
    if (!existing) {
      byPath.set(file.path, { ...file });
      continue;
    }
    const mtime = existing.mtime === undefined
      ? file.mtime
      : file.mtime === undefined
        ? existing.mtime
        : Math.max(existing.mtime, file.mtime);
    byPath.set(file.path, {
      ...existing,
      additions: existing.additions + file.additions,
      deletions: existing.deletions + file.deletions,
      untracked: existing.untracked === true || file.untracked === true,
      ...(mtime !== undefined ? { mtime } : {}),
    });
  }
  return [...byPath.values()];
}

export function App(): React.JSX.Element {
  const controller = useSettings();
  const available = hasBridge() && typeof window.innocencecode?.getBudget === "function"
    && typeof window.innocencecode?.updateBudget === "function" && typeof window.innocencecode?.onBudgetChanged === "function";
  const rates = activeRates(controller.settings);
  return (
    <BudgetProvider client={available ? api : undefined} pricesReady={rates === "free" || rates === "priced"}>
      <ActiveRateContext.Provider value={rates}>
        <Application budgetEnabled={available} controller={controller} />
      </ActiveRateContext.Provider>
    </BudgetProvider>
  );
}

function Application({ budgetEnabled, controller }: { budgetEnabled: boolean; controller: SettingsController }): React.JSX.Element {
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const shortcuts = useShortcutPreferences(hasBridge() && typeof api.getShortcuts === "function" ? api : undefined, appInfo?.platform);
  const openBranch = useRef<(() => void) | null>(null);
  const [resolvedTheme, setResolvedTheme] = useState<"dark" | "light">("dark");
  const { settings, readState, retryRead, patch, saveApiKey } = controller;
  const providerEditor = useProviderEditor(settings?.profiles);
  const sessions = useSessions();
  const sidebar = useSidebarState();
  const { view, setView, guardRef, openCreated } = useGuardedView();
  const landing = sessions.activeId === null;
  const { prepare, suspend, resume, forgetWorkbench, props: landingInput } = useLandingInput(landing && view === "chat", settings?.workspaceRoot);
  const newChat = useCallback(() => setView("chat", () => {
    resume(sessions.pendingProject);
    sessions.newSession();
  }), [setView, resume, sessions.newSession, sessions.pendingProject]);
  useEffect(() => {
    if (hasBridge() && typeof api.onMenuNewSession === "function") {
      return api.onMenuNewSession(() => { if (!shortcutBlocked()) newChat(); });
    }
  }, [newChat]);
  // 活动会话被归档（侧栏行归档/启动自动归档/重启回放）即离开——主区不得停留在
  // 已归档任务上，标题栏菜单路径之外的全部归档来源由此统一兜底。
  useArchivedSessionGuard(sessions.activeId, sidebar.archived, sessions.newSession);
  const [traceOpen, setTraceOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [composerDrafts] = useState(createComposerDrafts);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  // 首次启动引导：设置装载后检测到 onboarded === false 自动弹出一次（之后可从常规设置重开）。
  const [showOnboarding, setShowOnboarding] = useState(false);
  // 数据存储根（常规设置页展示用）；桥缺失时保持 null（对应卡片隐藏）。
  const [dataRoot, setDataRoot] = useState<string | null>(null);

  const lang = settings?.locale || appInfo?.locale || "zh-CN";
  const t = useMemo(() => createT(lang), [lang]);

  const showError = useCallback((message: string) => {
    setError(message);
    if (errorTimer.current) clearTimeout(errorTimer.current);
    errorTimer.current = setTimeout(() => setError(null), 4000);
  }, []);

  const deleteSession = useSessionDeletion(sessions.deleteSession, showError, t("chat.error.deleteFailed"));
  const permissionLifecycle = usePermissionRequestLifecycle();
  useEffect(() => {
    if (!hasBridge()) return;
    const bridge = window.innocencecode as Partial<InnocenceCodeApi> | undefined;
    if (typeof bridge?.onChatPermissionSettled !== "function") return;
    return bridge.onChatPermissionSettled((event) => permissionLifecycle.settle(event.sessionId, event.requestId));
  }, [permissionLifecycle]);

  const chat = useChatStream({
    activeId: sessions.activeId,
    permissionLifecycle,
    ensureSessionForSend: sessions.ensureSessionForSend,
    onError: (kind, detail) =>
      showError(
        detail ??
          t(
            kind === "createSession"
              ? "chat.error.createSession"
              : kind === "resendFailed"
                ? "chat.error.resendFailed"
                : "chat.error.sendFailed",
          ),
      ),
  });

  const sessionCost = useAppSessionCost({
    sessionId: chat.historyLoading || chat.historyRecovery ? null : sessions.activeId,
    messages: chat.messages,
    settings,
    settingsViewOpen: view === "settings",
    patch,
  });

  // 列表尚未装载或广播短暂落后时，活动会话及待创建的新会话不能被清理。
  const previousSessionIdsRef = useRef<readonly string[] | null>(null);
  useEffect(() => {
    const ids = sessions.sessions.map((session) => session.id);
    const previous = previousSessionIdsRef.current;
    if (previous === null) {
      // 初始空数组只是装载占位；权威列表首次到达后再建立基线。
      if (ids.length === 0) return;
    } else if (ids.length === previous.length && ids.every((id, index) => id === previous[index])) {
      return;
    }
    previousSessionIdsRef.current = ids;
    const liveIds = new Set(ids);
    if (sessionsRef.current.activeId !== null) liveIds.add(sessionsRef.current.activeId);
    composerDrafts.prune(liveIds);
  }, [sessions.sessions]);

  // 右侧 dock：多标签（子代理 + 辅助对话实例 + 审查 + 文件预览）+ 可拖宽度 + 运行实况；
  // 新运行自动打开一次并直达子代理标签（可发现性）；时间线工具行点入定位。
  const [dockOpen, setDockOpen] = useState(false);
  const [dockTabs, setDockTabs] = useState<DockTabInstance[]>([]);
  const [activeDockTabId, setActiveDockTabId] = useState<string | null>(null);
  const [lastTerminalTabId, setLastTerminalTabId] = useState<string | null>(null);
  const dockTabsRef = useRef(dockTabs);
  dockTabsRef.current = dockTabs;
  const nextTerminalSeqRef = useRef(0);
  const [dockWidth, setDockWidth] = useState(() => {
    const saved = Number(localStorage.getItem("rightDockWidth"));
    return Number.isFinite(saved) && saved > 0 ? clampDockWidth(saved) : DEFAULT_DOCK_WIDTH;
  });
  const [dockResizing, setDockResizing] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("general");
  const connectionsApi = hasBridge() && typeof api.listConnections === "function" &&
    typeof api.retryConnection === "function" && typeof api.onConnectionsChanged === "function" ? api : undefined;
  const connections = useConnectionReturn(view === "settings" && settingsSection === "mcp",
    () => setView("settings", () => setSettingsSection("mcp")), setDockOpen);
  const requests = usePendingSurface({
    onConnections: connectionsApi && connections.back,
    client: hasBridge() && typeof api.listPendingRequests === "function" && typeof api.locatePendingRequest === "function"
      && typeof api.onPendingRequestsChanged === "function" ? api : undefined,
    t, view, setView, guardRef, openCreated, activeId: sessions.activeId,
    current: activeDockTabId, tabs: dockTabs, dockOpen,
    activate: setActiveDockTabId, changeTabs: setDockTabs, showDock: setDockOpen,
    select(id) {
      if (landing) suspend(sessions.pendingProject);
      void sidebar.markUnread(id, false);
      sessions.selectSession(id);
    },
  });
  const dockWidthRef = useRef(dockWidth);
  dockWidthRef.current = dockWidth;
  /** 打开/激活某类 dock 标签：subagents/review 单例；aux 建标签即建 aux 会话。 */
  const newDockTab = useCallback(
    (kind: DockTabKind) => {
      setDockOpen(true);
      if (kind === "subagents" || kind === "review" || kind === "todo") {
        setDockTabs((tabs) =>
          tabs.some((tab) => tab.id === kind)
            ? tabs
            : [...tabs, { id: kind, kind, createdAt: Date.now() }],
        );
        setActiveDockTabId(kind);
        return;
      }
      // aux：项目根沿用主会话（无激活会话时取落地态选择），aux 标记不进侧边栏。
      // 标题编号由 dock 按存活 aux 标签动态推导（会话标题仅作内部标识）。
      const root =
        sessions.sessions.find((session) => session.id === sessions.activeId)?.workspaceRoot?.trim() ||
        sessions.pendingProject.trim();
      if (kind === "terminal") {
        // 终端：一标签一 PTY（多实例），标题 = 项目目录名；空根由主进程回退主目录。
        const tab: DockTabInstance = {
          id: `term_${Date.now().toString(36)}_${(nextTerminalSeqRef.current++).toString(36)}`,
          kind: "terminal",
          title: root ? projectName(root) : undefined,
          cwd: root,
          createdAt: Date.now(),
        };
        setDockTabs((tabs) => [...tabs, tab]);
        setActiveDockTabId(tab.id);
        if (kind === "terminal") setLastTerminalTabId(tab.id);
        return;
      }
      if (kind === "browser") {
        // 浏览器：多实例；标题随页面标题回写（缺省「浏览器」，见 updateDockTab）。
        const tab: DockTabInstance = {
          id: `browser_${Date.now().toString(36)}_${(nextTerminalSeqRef.current++).toString(36)}`,
          kind: "browser",
          createdAt: Date.now(),
        };
        setDockTabs((tabs) => [...tabs, tab]);
        setActiveDockTabId(tab.id);
        return;
      }
      void api
        .createSession({ title: t("dock.tile.chat"), workspaceRoot: root || undefined, aux: true })
        .then((session) => {
          const tab: DockTabInstance = {
            id: `aux:${session.id}`,
            kind: "aux",
            sessionId: session.id,
            createdAt: Date.now(),
          };
          setDockTabs((tabs) => [...tabs, tab]);
          setActiveDockTabId(tab.id);
        })
        .catch(() => showError(t("chat.error.createSession")));
    },
    [sessions.sessions, sessions.activeId, sessions.pendingProject, t, showError],
  );

  /** 激活实例 chip；终端被激活时同步固定「终端」页签的最近实例锚点。 */
  const activateDockTab = useCallback((id: string) => {
    setActiveDockTabId(id);
    if (dockTabsRef.current.find((tab) => tab.id === id)?.kind === "terminal") {
      setLastTerminalTabId(id);
    }
  }, []);

  /** 关闭 dock 标签：aux 标签连同其会话删除（运行时资源由 sessionDelete 释放）。 */
  const closeDockTab = useCallback(async (id: string) => {
    const tab = dockTabsRef.current.find((candidate) => candidate.id === id);
    if (tab?.kind === "aux" && tab.sessionId && !await deleteSession(tab.sessionId)) return;
    const next = dockTabsRef.current.filter((candidate) => candidate.id !== id);
    dockTabsRef.current = next;
    setDockTabs((tabs) => tabs.filter((candidate) => candidate.id !== id));
    setActiveDockTabId((current) => (current === id ? (next.at(-1)?.id ?? null) : current));
    setLastTerminalTabId((current) => {
      if (current !== id) return current;
      return next
        .filter((candidate) => candidate.kind === "terminal")
        .sort((a, b) => b.createdAt - a.createdAt)[0]?.id ?? null;
    });
  }, [deleteSession]);

  /** 浏览器标签的页面标题/favicon 回写（chip 文案/图标）。 */
  const updateDockTab = useCallback((id: string, patch: Partial<Pick<DockTabInstance, "title" | "favicon">>) => {
    setDockTabs((tabs) => tabs.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab)));
  }, []);

  const { openDockFile, openProjectFile, returnToTool, behindFile } = useDockFiles(
    setDockTabs, setActiveDockTabId, setDockOpen,
    { sessionId: sessions.activeId, tabs: dockTabs, activeTabId: activeDockTabId, open: dockOpen },
  );
  const agents = useSubagentSurface({
    t, activeId: sessions.activeId, parents: sessions.sessions, archived: sidebar.archived,
    loading: chat.historyLoading, unavailable: !!chat.historyRecovery, tabs: dockTabs,
    current: behindFile ? "subagents" : activeDockTabId, visible: dockOpen,
    autoOpen: view === "chat" && !returnToTool && !requests.keepFocus && !activeDockTabId?.startsWith("aux:"),
    show: () => newDockTab("subagents"), close: () => setDockOpen(false), activate: activateDockTab,
  });
  const { activeRuns, runGroups, runsDetail, overview } = agents;
  const codeAppearance = useCodeAppearance(settings);
  const runDisplay = useRunDisplay(settings, agents.selected, permissionLifecycle);

  const { openTurn, openWorkspace: openWorkspaceReview, target: reviewTarget } = useTurnReview(
    sessions.activeId, dockOpen, newDockTab, activeDockTabId === "review",
  );

  /** 胶囊与固定页签共用的命令出口：打开对应停靠页，子代理可带定位选项。 */
  const openPrimaryDockTab = useCallback(
    (tab: PrimaryDockTab, opts?: { archive?: boolean; runId?: string }) => {
      if (tab === "review") return openWorkspaceReview();
      if (tab === "subagents") {
        overview(opts?.runId, opts?.archive);
        return;
      }
      if (tab === "terminal") {
        const terminal = dockTabsRef.current.find((candidate) => candidate.id === lastTerminalTabId)
          ?? dockTabsRef.current
            .filter((candidate) => candidate.kind === "terminal")
            .sort((a, b) => b.createdAt - a.createdAt)[0];
        if (terminal) activateDockTab(terminal.id);
        else newDockTab("terminal");
        return;
      }
      newDockTab(tab);
    },
    [activateDockTab, lastTerminalTabId, newDockTab, overview, openWorkspaceReview],
  );

  /** 顶栏终端钮：开合聊天页底部终端面板（右侧 dock 的终端标签走 dock 首页/＋ 菜单）。
      开合状态随 uiState 持久化；恢复为开时 TerminalPanel 会自动拉起一个终端。 */
  const [terminalPanelOpen, setTerminalPanelOpen] = useState(() => loadUiState().terminalPanelOpen);
  useEffect(() => {
    patchUiState({ terminalPanelOpen });
  }, [terminalPanelOpen]);
  const toggleTerminalPanel = useCallback(() => setTerminalPanelOpen((value) => !value), []);

  /** dock 左缘拖拽调宽：右锚定布局，指针左移 = 变宽；抬起时持久化。 */
  const handleDockResizeStart = useCallback((event: React.PointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = dockWidthRef.current;
    setDockResizing(true);
    document.body.style.userSelect = "none";
    const onMove = (move: PointerEvent) => {
      setDockWidth(clampDockWidth(startWidth + (startX - move.clientX)));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      setDockResizing(false);
      document.body.style.userSelect = "";
      localStorage.setItem("rightDockWidth", String(dockWidthRef.current));
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
  }, []);

  useEffect(() => {
    if (!hasBridge()) return;
    void api.getAppInfo().then(setAppInfo).catch(() => undefined);
    void api.getTheme().then(({ resolved }) => { applyTheme(resolved); setResolvedTheme(resolved); }).catch(() => undefined);
    return api.onThemeChanged((_mode, resolved) => { applyTheme(resolved); setResolvedTheme(resolved); });
  }, []);

  // 外观设置注入渲染层：界面/代码字号（根变量）与代码长行换行（根类）。
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--font-size-ui", `${settings?.uiFontSize ?? 14}px`);
    root.style.setProperty("--font-size-code", `${settings?.codeFontSize ?? 14}px`);
    root.classList.toggle("code-wrap", settings?.codeWordWrap === true);
  }, [settings?.uiFontSize, settings?.codeFontSize, settings?.codeWordWrap]);

  const patchSettings = useCallback(
    (next: HarnessSettingsPatch) => {
      void patch(next).catch(() => showError(t("chat.error.sendFailed")));
    },
    [patch, showError, t],
  );

  const setThemeMode = useCallback(
    (mode: ThemeMode) => {
      patchSettings({ themeMode: mode });
      if (hasBridge()) void api.setTheme(mode).catch(() => undefined);
    },
    [patchSettings],
  );

  // 首启引导：设置首次装载时只检查一次（跳过/完成都会落 onboarded，不再自动弹）。
  const onboardingCheckedRef = useRef(false);
  useEffect(() => {
    if (onboardingCheckedRef.current || settings === null) return;
    onboardingCheckedRef.current = true;
    if (settings.onboarded === false) setShowOnboarding(true);
  }, [settings]);

  const finishOnboarding = useCallback(
    (choice: OnboardingChoice) => {
      // 主题走主题通道（与 SettingsView 的 onSetTheme 同路径），其余字段直接补丁。
      setThemeMode(choice.themeMode);
      patchSettings({ locale: choice.locale, permissionMode: choice.permissionMode, onboarded: true });
      setShowOnboarding(false);
    },
    [patchSettings, setThemeMode],
  );

  const skipOnboarding = useCallback(() => {
    patchSettings({ onboarded: true });
    setShowOnboarding(false);
  }, [patchSettings]);

  // 数据根：挂载与进入设置视图时刷新（常规页展示用）。
  const settingsViewOpen = view === "settings";
  // 进入设置视图时自动收起右侧 dock（设置页不占聊天列，dock 内容是聊天上下文）。
  useEffect(() => {
    if (settingsViewOpen) setDockOpen(false);
  }, [settingsViewOpen]);
  useEffect(() => {
    if (!hasBridge()) return;
    let cancelled = false;
    void api
      .getDataRoot()
      .then((info) => {
        if (!cancelled) setDataRoot(info.path);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [settingsViewOpen]);

  // 迁移数据根：选目录 → main 落指针并重启（成功无需 UI）；失败弹错误 toast。
  const changeDataRoot = useCallback(async () => {
    if (!hasBridge()) return;
    const dir = await api.pickDirectory().catch(() => null);
    if (!dir) return;
    const res = await api.setDataRoot(dir).catch(() => null);
    if (!res || !res.ok) showError(t("settings.general.dataRoot.error"));
  }, [showError, t]);

  // 终端生效字体（显式覆盖 > 系统终端继承 > null = 沿用 --font-mono token）。
  const terminalFont = useTerminalFont(settings);

  // 落地页分支胶囊：探测落地态选中项目根的分支。
  const [landingBranch, setLandingBranch] = useState<string | null>(null);
  useEffect(() => {
    const root = sessions.pendingProject.trim();
    if (!hasBridge() || root === "") {
      setLandingBranch(null);
      return;
    }
    let cancelled = false;
    void api
      .workspaceGitBranch(root)
      .then((branch) => {
        if (!cancelled) setLandingBranch(branch);
      })
      .catch(() => {
        if (!cancelled) setLandingBranch(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sessions.pendingProject]);

  // 会话根（回落全局工作区）的分支 + 更改统计；流式结束后刷新。
  const activeSession = sessions.sessions.find((session) => session.id === sessions.activeId);
  const sessionRoot = activeSession?.workspaceRoot?.trim() || settings?.workspaceRoot?.trim() || "";
  // 标题栏项目/分支胶囊只反映会话自身绑定的项目（不回落全局工作区），与侧边栏
  // 「任务」分组口径一致；提交/审查仍用 sessionRoot（agent 实际工作目录）。
  const titleProjectRoot = activeSession?.workspaceRoot?.trim() ?? "";
  const [sessionGit, setSessionGit] = useState<SessionGitState>({ root: "", branch: null });
  const [reviewFiles, setReviewFiles] = useState<ReviewFilesState>({ root: "", loaded: false, files: [] });
  // 分支面板检出、暂存或提交成功后自增，驱动 Git 数据重拉。
  const [gitTick, setGitTick] = useState(0);
  const [streamEndTick, setStreamEndTick] = useState(0);
  const wasStreamingRef = useRef(chat.streaming);
  useEffect(() => {
    if (wasStreamingRef.current && !chat.streaming) setStreamEndTick((tick) => tick + 1);
    wasStreamingRef.current = chat.streaming;
  }, [chat.streaming]);
  // Git 图谱对话框：非 null = 打开（值为目标工作区根）。
  const [graphRoot, setGraphRoot] = useState<string | null>(null);
  // 更改页与标题栏共用同一个提交弹层；外部打开请求携带预选动作。
  const [commitRequest, setCommitRequest] = useState<{ id: number; initialAction?: "commit" | "commitPush" } | null>(null);

  useEffect(() => {
    if (!hasBridge() || sessionRoot === "") {
      setSessionGit({ root: "", branch: null });
      setReviewFiles({ root: "", loaded: false, files: [] });
      return;
    }
    let cancelled = false;
    setSessionGit({ root: sessionRoot, branch: null });
    setReviewFiles({ root: sessionRoot, loaded: false, files: [] });
    void api.workspaceGitBranch(sessionRoot).then((branch) => {
      if (!cancelled) setSessionGit((current) => current.root === sessionRoot ? { ...current, branch } : current);
    }).catch(() => {
      if (!cancelled) setSessionGit((current) => current.root === sessionRoot ? { ...current, branch: null } : current);
    });
    void api.workspaceGitChanges(sessionRoot).then((changes) => {
      if (!cancelled) setSessionGit((current) => current.root === sessionRoot ? { ...current, changes: changes ?? undefined } : current);
    }).catch(() => {
      if (!cancelled) setSessionGit((current) => current.root === sessionRoot ? { ...current, changes: undefined } : current);
    });
    void Promise.all([
      api.workspaceGitReviewFiles(sessionRoot, "unstaged").catch(() => null),
      api.workspaceGitReviewFiles(sessionRoot, "staged").catch(() => null),
    ]).then(([unstaged, staged]) => {
      if (cancelled) return;
      if (!unstaged && !staged) {
        setReviewFiles({ root: sessionRoot, loaded: false, files: [] });
        return;
      }
      setReviewFiles({
        root: sessionRoot,
        loaded: true,
        files: mergeReviewFiles(unstaged?.files ?? [], staged?.files ?? []),
      });
    });
    return () => {
      cancelled = true;
    };
  }, [sessionRoot, sessions.activeId, gitTick, streamEndTick]);

  const branch = sessionGit.root === sessionRoot ? sessionGit.branch : null;
  const changes = sessionGit.root === sessionRoot ? sessionGit.changes : undefined;
  const filesDetail = reviewFiles.root === sessionRoot && reviewFiles.loaded ? reviewFiles.files : undefined;
  const isGitRepo = branch !== null || changes !== undefined || (reviewFiles.root === sessionRoot && reviewFiles.loaded);
  const todos = useMemo(() => latestTodos(chat.messages), [chat.messages]);
  const turnStartedAt = useMemo(() => {
    for (let index = chat.messages.length - 1; index >= 0; index -= 1) {
      const message = chat.messages[index]!;
      if (message.role === "user") return message.createdAt;
    }
    return 0;
  }, [chat.messages]);
  const activity = useMemo<CapsuleInput>(() => ({
    todos: {
      done: todos.filter((todo) => todo.status === "completed").length,
      total: todos.length,
    },
    changes: changes ? {
      changedFiles: changes.changedFiles,
      additions: changes.additions,
      deletions: changes.deletions,
    } : undefined,
    runs: {
      running: runGroups.running.length,
      finished: runGroups.completed.length,
      failed: runGroups.completed.filter((run) => run.status === "failed").length,
      finishedThisTurn: finishedThisTurn(activeRuns, turnStartedAt),
    },
  }), [activeRuns, changes, runGroups, todos, turnStartedAt]);

  const projectRoots = useMemo(
    () => [...new Set(sessions.sessions.map((session) => session.workspaceRoot?.trim() ?? "").filter((root) => root !== ""))],
    [sessions.sessions],
  );
  const changesByRoot = useProjectChanges(projectRoots, `${gitTick}:${streamEndTick}:${sessions.activeId}`);
  const dockBadges = useMemo(() => ({
    review: changes?.changedFiles ?? filesDetail?.length ?? 0,
    todo: todos.filter((todo) => todo.status === "in_progress").length,
    subagents: runGroups.running.length,
    terminal: dockTabs.filter((tab) => tab.kind === "terminal").length,
  }), [changes?.changedFiles, dockTabs, filesDetail?.length, runGroups.running.length, todos]);

  const openCommit = useCallback((preset: "commit" | "commitPush") => {
    setCommitRequest((current) => ({ id: (current?.id ?? 0) + 1, initialAction: preset }));
    // 更改页内切分支不会回流 App；打开共用弹层时同步一次当前分支，避免显示旧值。
    if (hasBridge() && sessionRoot !== "") {
      void api.workspaceGitBranch(sessionRoot).then((nextBranch) => {
        if (nextBranch !== null) {
          setSessionGit((current) => current.root === sessionRoot ? { ...current, branch: nextBranch } : current);
        }
      }).catch(() => undefined);
    }
  }, [sessionRoot]);

  const stageAll = useCallback(async () => {
    if (!hasBridge() || sessionRoot === "") return;
    try {
      const result = await api.workspaceGitStageAll(sessionRoot);
      if (!result.ok) {
        showError(result.error || t("dock.tile.unavailable"));
        return;
      }
      setGitTick((tick) => tick + 1);
    } catch (error) {
      showError(error instanceof Error ? error.message : String(error));
    }
  }, [sessionRoot, showError, t]);

  const runningIds = useMemo<ReadonlySet<string>>(
    () => new Set(chat.streaming && sessions.activeId ? [sessions.activeId] : []),
    [chat.streaming, sessions.activeId],
  );

  const openSettings = useCallback(() => {
    setView("settings", () => setSettingsSection("general"));
  }, [setView]);
  const updates = useAppUpdates(
    hasBridge() && typeof api.getAppUpdate === "function" && typeof api.onAppUpdate === "function" ? api : undefined,
    openSettings,
  );
  // 「管理模型」入口直达模型分区。
  const openModelSettings = useCallback(() => {
    setView("settings", () => setSettingsSection("models"));
  }, [setView]);

  // 应用菜单/Ctrl+O「打开工作区」：选目录后落回落地态并绑定该项目；取消不动。
  const openWorkspace = useCallback(async () => {
    if (!hasBridge()) return;
    const dir = await api.pickWorkspace();
    if (dir) setView("chat", () => {
      prepare("chat");
      sessions.setPendingProject(dir);
      sessions.newSession();
    });
  }, [sessions, setView, prepare]);

  // 分组「⊕」/空分组提示：建空会话并归入该组（项目根沿用当前会话/落地态选择）。
  const newSessionInGroup = useCallback(
    (groupId: string) => {
      if (!hasBridge()) return;
      const root = sessionRoot || sessions.pendingProject.trim();
      openCreated(async () => {
        const session = await api.createSession({ title: t("sidebar.nav.newChat"), workspaceRoot: root || undefined });
        await api.moveSession(session.id, { kind: "group", groupId });
        return () => sessions.selectSession(session.id);
      }, () => showError(t("chat.error.createSession")));
    },
    [openCreated, sessionRoot, sessions, showError, t],
  );

  // 「…」菜单「复制任务/日志路径」：main 侧现取产物路径后写剪贴板。
  const copySessionPath = useCallback(
    (kind: "taskPath" | "logPath") => {
      if (!hasBridge() || !activeSession) return;
      void api
        .getSessionPaths(activeSession.id)
        .then((paths) => {
          const value = paths[kind];
          if (value) void navigator.clipboard?.writeText(value).catch(() => undefined);
        })
        .catch(() => undefined);
    },
    [activeSession],
  );

  // 归档当前任务后立即离开它；否则侧栏已隐藏该任务，主区和下次启动却仍会
  // 通过 activeId/lastSessionId 停留在已归档任务上。
  const archiveActiveSession = useCallback(async () => {
    if (!activeSession) return;
    await sidebar.archive(activeSession.id);
    newChat();
  }, [activeSession, newChat, sidebar]);

  const renameActiveSession = useCallback(async () => {
    if (!activeSession) return;
    const title = window.prompt(t("rename.prompt"), activeSession.title)?.trim();
    if (!title || title === activeSession.title) return;
    await api.renameSession(activeSession.id, title).catch(() => showError(t("rename.failed")));
  }, [activeSession, showError, t]);

  const markActiveSessionUnread = useCallback(async () => {
    if (!activeSession) return;
    await sidebar.markUnread(activeSession.id, true);
    newChat();
  }, [activeSession, newChat, sidebar]);

  const selectSession = useCallback((id: string) => {
    setView("chat", () => {
      void sidebar.markUnread(id, false);
      sessions.selectSession(id);
    });
  }, [sessions, sidebar, setView]);

  const dismissSearchDrawer = useRef<() => void>(() => {});
  const selectSearchResult = (id: string) => {
    dismissSearchDrawer.current();
    selectSession(id);
  };
  const search = useSessionSearch({
    client: hasBridge() && typeof api.searchSessions === "function" ? api : undefined,
    sessions: sessions.sessions, archived: sidebar.archived, activeId: view === "chat" ? sessions.activeId : null,
    onSelect: selectSearchResult, guardedOpen: view === "automation" ? openCreated : undefined,
    selectAfterGuard: (id) => { dismissSearchDrawer.current(); void sidebar.markUnread(id, false); sessions.selectSession(id); },
  });
  const openSearch = useCallback((dismiss: () => void) => {
    dismissSearchDrawer.current = dismiss;
    search.show();
  }, [search.show]);
  const automation = useAutomationNavigation({
    view, activeId: sessions.activeId, selectSession, openHistory: () => setView("automation"),
    ready: !chat.historyLoading && !chat.historyRecovery, messages: chat.messages, revision: chat.historyRevision,
    closeDock: () => setDockOpen(false), openReview: () => newDockTab("review"), openTurn,
    reviewActive: dockOpen && activeDockTabId === "review", turnSequence: reviewTarget?.sequence ?? 0,
  });

  const budgetMenu = useBudgetMenu({
    enabled: budgetEnabled, t, onSelect: selectSession, onManageModels: openModelSettings,
    workspaceRoot: (landing ? sessions.pendingProject.trim() : titleProjectRoot) || settings?.workspaceRoot?.trim() || "",
  });

  const fork = useSessionFork({
    activeId: sessions.activeId,
    isChatView: view === "chat",
    messages: chat.messages,
    streaming: chat.streaming,
    selectSession,
  });

  const titleMenuItems: TitleBarMenuItem[] | undefined = useMemo(() => {
    if (landing || !activeSession) return undefined;
    const pinned = sidebar.pinned[activeSession.id] === true;
    return [
      {
        id: "pin",
        label: pinned ? t("titlebar.menu.unpin") : t("titlebar.menu.pin"),
        onSelect: () => void sidebar.setPinned(activeSession.id, !pinned),
      },
      { id: "rename", label: t("titlebar.menu.rename"), onSelect: () => void renameActiveSession() },
      { id: "archive", label: t("titlebar.menu.archive"), onSelect: () => void archiveActiveSession() },
      { id: "markUnread", label: t("titlebar.menu.markUnread"), onSelect: () => void markActiveSessionUnread() },
      {
        id: "openExplorer",
        label: t("titlebar.menu.openExplorer"),
        separatorBefore: true,
        disabled: titleProjectRoot === "",
        onSelect: () => void api.revealPath(titleProjectRoot).catch(() => undefined),
      },
      {
        id: "copyPath",
        label: t("titlebar.menu.copyPath"),
        disabled: titleProjectRoot === "",
        onSelect: () => void navigator.clipboard?.writeText(titleProjectRoot).catch(() => undefined),
      },
      { id: "copyTaskPath", label: t("titlebar.menu.copyTaskPath"), onSelect: () => copySessionPath("taskPath") },
      { id: "copyLogPath", label: t("titlebar.menu.copyLogPath"), onSelect: () => copySessionPath("logPath") },
      {
        id: "copySessionId",
        label: t("titlebar.menu.copySessionId"),
        onSelect: () => void navigator.clipboard?.writeText(activeSession.id).catch(() => undefined),
      },
      { id: "goSettings", label: t("titlebar.menu.goSettings"), onSelect: openSettings },
      { id: "viewTrace", label: t("titlebar.menu.viewTrace"), separatorBefore: true, onSelect: () => setTraceOpen(true) },
      {
        id: "feedback",
        label: t("titlebar.menu.feedback"),
        onSelect: () => void api.openExternal(ISSUES_URL).catch(() => undefined),
      },
    ];
  }, [landing, activeSession, t, titleProjectRoot, sidebar, copySessionPath, archiveActiveSession, renameActiveSession, markActiveSessionUnread, openSettings]);

  return (
    <ShortcutContext.Provider value={shortcuts}>
    <FileWriteProvider client={hasBridge() && typeof api.fileWrites === "function" && typeof api.onFileWrites === "function" ? api : undefined}
      activeId={view === "chat" ? sessions.activeId : null} sessions={sessions.sessions} archived={sidebar.archived}
      onUnavailable={() => showError(t("fileWrites.unavailable"))}
      onGo={(actor) => {
        search.close();
        selectSession(actor.sessionId);
        if (actor.childId) agents.openChild(actor.sessionId, actor.childId);
        else if (isDockDrawer(window.innerWidth) || activeDockTabId === "subagents") setDockOpen(false);
      }}>
    <PendingCardContext.Provider value={requests.cards}>
    <QuestionDraftProvider>
    <AppShell
      t={t}
      view={view}
      onViewChange={setView}
      onNewSession={newChat}
      onOpenSearch={openSearch}
      onShortcut={(action) => {
        if (action === "pending") {
          if (requests.openList) requests.openList();
          else showError(t("shortcuts.noPending"));
        } else if (view !== "chat" || landing || !activeSession) showError(t(action === "branch" ? "shortcuts.noBranchChat" : "shortcuts.noChat"));
        else if (action === "terminal") toggleTerminalPanel();
        else if (branch && titleProjectRoot && openBranch.current) openBranch.current();
        else showError(t("shortcuts.noBranch"));
      }}
      onOpenWorkspace={() => void openWorkspace()}
      toast={error}
      dock={
        <RightDock
          t={t}
          tabs={dockTabs}
          activeTabId={activeDockTabId}
          code={codeAppearance}
          stream={runDisplay}
          onReturnToTool={returnToTool}
          subagentBehindFile={behindFile}
          onActivateTab={activateDockTab}
          onCloseTab={closeDockTab}
          onNewTab={kind => kind === "subagents" ? agents.openTab() : newDockTab(kind)}
          runs={agents.dockRuns}
          subagentSource={agents.source}
          selectedChildId={agents.selectedId}
          onSelect={agents.select}
          onOpenFile={openDockFile}
          subagentsArchive={agents.archive}
          onSubagentsArchive={agents.changeArchive}
          onCancelRun={agents.cancelDock}
          activeTerminalId={lastTerminalTabId}
          badges={dockBadges}
          todos={todos}
          onCloseDock={() => setDockOpen(false)}
          onShowHome={() => setActiveDockTabId(null)}
          renderAuxTab={(tab) => (
            <TaskRunProvider runs={agents.auxRuns(tab.sessionId ?? "")} sessionId={tab.sessionId ?? null}>
            <AuxChatView
              t={t}
              onOpenFile={openDockFile}
              onOpenSubagent={clue => agents.task(tab.sessionId ?? "", clue, tab.id)}
              sessionId={tab.sessionId ?? ""}
              composerDrafts={requests.auxDrafts}
              permissionLifecycle={permissionLifecycle}
              settings={settings}
              onPatchSettings={patchSettings}
              onManageModels={openModelSettings}
              onError={showError}
            />
            </TaskRunProvider>
          )}
          renderReviewTab={() => !dockOpen ? null : automation.task ? (
            <AutomationTaskReview t={t} location={automation.task} />
          ) : (
            <TurnReviewPanel t={t} sessionId={sessions.activeId ?? ""} historyRevision={chat.historyRevision}
              workspaceRoot={sessionRoot}
              command={hasBridge() ? api.turnReviewCommand : undefined}
              onApplied={() => setGitTick((tick) => tick + 1)}
              messages={chat.messages} target={reviewTarget} load={loadTurnReview}>
              <ReviewView
                t={t}
                workspaceRoot={sessionRoot}
                reloadSignal={`${gitTick}:${streamEndTick}`}
                loadFiles={(root, scope) => hasBridge() ? api.workspaceGitReviewFiles(root, scope) : Promise.resolve(null)}
                loadDiff={(root, scope, relPath) => hasBridge() ? api.workspaceGitReviewDiff(root, scope, relPath) : Promise.resolve(null)}
                branch={branch}
                onStageAll={hasBridge() && sessionRoot !== "" ? stageAll : undefined}
                onOpenCommit={openCommit}
              />
            </TurnReviewPanel>
          )}
          renderTerminalTab={(tab) => (
            <DockTerminalView
              t={t}
              terminalId={tab.id}
              workspaceRoot={tab.cwd ?? ""}
              visible={tab.id === activeDockTabId}
              fontSize={settings?.codeFontSize}
              fontFamily={terminalFont}
            />
          )}
          renderBrowserTab={(tab) => (
            <BrowserAccess
              enabled={settings?.browserEnabled !== false}
              t={t}
              onOpenSettings={() => {
                setView("settings", () => setSettingsSection("browser"));
              }}
            >
              <BrowserView
                t={t}
                onTitleChange={(title, favicon) =>
                  updateDockTab(tab.id, {
                    ...(title ? { title } : {}),
                    ...(favicon ? { favicon } : {}),
                  })
                }
              />
            </BrowserAccess>
          )}
          onResizeStart={handleDockResizeStart}
        />
      }
      dockOpen={dockOpen}
      onCloseRequestDrawer={requests.closeDrawer}
      onCloseAgentDrawer={activeDockTabId === "subagents" ? () => setDockOpen(false) : undefined}
      onCloseReviewDrawer={activeDockTabId === "review" ? () => setDockOpen(false) : undefined}
      dockWidth={dockWidth}
      dockResizing={dockResizing}
      titleBar={(nav) => (
        <TitleBar
          searchHit={search.match?.hit}
          t={t}
          platform={appInfo?.platform}
          sidebarOpen={nav.sidebarOpen}
          pendingEntry={(!nav.sidebarOpen || view === "settings") && requests.entry(true)}
          onToggleSidebar={nav.toggleSidebar}
          landing={landing || view !== "chat"}
          title={activeSession?.title ?? ""}
          project={titleProjectRoot ? projectName(titleProjectRoot) : ""}
          branch={landing || view !== "chat" || titleProjectRoot === "" ? null : branch}
          branchSlot={
            landing || view !== "chat" || titleProjectRoot === "" ? undefined : (
              <BranchPicker
                openRef={openBranch}
                t={t}
                root={titleProjectRoot}
                current={branch}
                onSwitched={() => setGitTick((tick) => tick + 1)}
                onError={showError}
                onOpenGraph={titleProjectRoot !== "" ? () => setGraphRoot(titleProjectRoot) : undefined}
              />
            )
          }
          commitSlot={
            landing || view !== "chat" ? undefined : (
              <TitleBarCommitButton
                t={t}
                root={sessionRoot}
                branch={branch}
                changes={changes}
                disabled={!isGitRepo}
                onSwitched={() => setGitTick((tick) => tick + 1)}
                onCommitted={() => setGitTick((tick) => tick + 1)}
                onError={showError}
                onOpenGraph={sessionRoot !== "" ? () => setGraphRoot(sessionRoot) : undefined}
                initialAction={commitRequest?.initialAction}
                openRequest={commitRequest?.id}
                onOpenChange={(open) => {
                  if (!open) setCommitRequest(null);
                }}
              />
            )
          }
          menuItems={titleMenuItems}
          externalEditor={view !== "settings" && <WorkspaceEditorLauncher api={hasBridge() ? api : undefined} t={t} onError={(cause) => showError(String(cause))} target={activeSession
            ? (titleProjectRoot ? { sessionId: activeSession.id } : undefined)
            : (sessions.pendingProject.trim() ? { workspaceRoot: sessions.pendingProject.trim() } : undefined)} />}
          appMenu={
            <AppMenu
              {...budgetMenu?.actions}
              t={t}
              platform={appInfo?.platform}
              version={appInfo?.version}
              workspaceRoot={sessionRoot || sessions.pendingProject.trim()}
              onNewTask={newChat}
              onOpenWorkspace={() => void openWorkspace()}
              onCheckUpdates={updates?.openFromMenu}
              onFeedback={hasBridge() ? () => void api.openExternal(ISSUES_URL).catch(() => undefined) : undefined}
              onError={showError}
            />
          }
          terminalActive={terminalPanelOpen}
          onToggleTerminal={toggleTerminalPanel}
          dockOpen={dockOpen}
          onToggleDock={() => setDockOpen((value) => !value)}
        />
      )}
      sidebar={(dismiss) =>
        view === "settings" ? (
          <SettingsSidebar
            t={t}
            section={settingsSection}
            onSelect={(section) => {
              dismiss();
              setSettingsSection(section);
            }}
            onBack={() => {
              dismiss();
              setView("chat");
            }}
          />
        ) : (
          <Sidebar
            t={t}
            pendingEntry={requests.entry(false, dismiss)}
            sessions={sessions.sessions}
            activeId={sessions.activeId}
            runningIds={runningIds}
            subagentRows={agents.sidebar}
            selectedSubagent={agents.selected}
            onOpenSubagent={(parentId, childId) => {
              dismiss();
              setView("chat", () => {
                if (landing) suspend(sessions.pendingProject);
                void sidebar.markUnread(parentId, false);
                sessions.selectSession(parentId);
                agents.openChild(parentId, childId);
              });
            }}
            archived={sidebar.archived}
            pinned={sidebar.pinned}
            unread={sidebar.unread}
            groups={sidebar.groups}
            changesByRoot={changesByRoot}
            onSelect={(id) => {
              dismiss();
              selectSession(id);
            }}
            onNew={() => {
              dismiss();
              newChat();
            }}
            onDelete={(id) => void deleteSession(id)}
            onArchive={(id) => void sidebar.archive(id)}
            onRestore={(id) => void sidebar.restore(id)}
            onOpenSettings={openSettings}
            onSearch={() => openSearch(dismiss)}
            onAutomation={() => { dismiss(); setView("automation"); }}
            onWorkbench={() => { dismiss(); setView("workbench"); }}
            onNewProject={hasBridge() ? () => void openWorkspace() : undefined}
            onNewTaskInProject={(root) => setView("chat", () => {
              prepare("chat");
              sessions.setPendingProject(root);
              sessions.newSession();
            })}
            onOpenProjectFile={(root, rel) => openProjectFile(root, rel)}
            onRevealProject={
              hasBridge()
                ? (root) => void api.revealPath(root).catch(() => undefined)
                : undefined
            }
            groupActions={{
              createGroup: (name, color) => void sidebar.createGroup(name, color),
              moveSession: (id, groupId) => void sidebar.moveSessionTo(id, groupId),
              moveToTop: (groupId, sessionId) => void sidebar.moveGroupSessionToTop(groupId, sessionId),
              newSessionInGroup: (groupId) => { dismiss(); newSessionInGroup(groupId); },
              deleteGroup: (groupId) => void sidebar.deleteGroup(groupId),
            }}
          />
        )
      }
      main={(nav) => {
        if (nav.view === "settings") {
          return (
            <SettingsView
              t={t}
              settings={settings}
              readState={readState}
              onRetryRead={retryRead}
              providerEditor={providerEditor}
              appInfo={appInfo}
              updates={updates}
              section={settingsSection}
              onNavigateSection={setSettingsSection}
              onPatchSettings={patchSettings}
              onPatchBrowserSettings={patch}
              onPatchComputerSettings={patch}
              onPatchPermissionSettings={patch}
              onPatchMemorySettings={patch}
              memoryApi={hasBridge() ? api : undefined}
              mcpApi={hasBridge() ? api : undefined}
              instructionsApi={hasBridge() && typeof api.instructionSessions === "function" ? api : undefined}
              instructionSessionId={sessions.activeId}
              connectionsApi={connectionsApi} connectionSessionId={sessions.activeId}
              connectionTarget={connections.target} onConnectionRequest={requests.locateConnection}
              subagentApi={hasBridge() ? api : undefined}
              skillsApi={hasBridge() ? api : undefined}
              commandsApi={hasBridge() ? api : undefined}
              hooksApi={hasBridge() ? api : undefined}
              hookHistoryApi={hasBridge() && typeof api.readHookHistory === "function" &&
                typeof api.clearHookHistory === "function" && typeof api.onHookHistoryChanged === "function" ? api : undefined}
              hookSessionId={sessions.activeId}
              onCreateSkill={hasBridge() ? (target) => startSkillCreation(target, {
                selectMode: () => patch({ activeAgentMode: "skills-creator" }),
                openChat: (root) => {
                  sessions.newSession();
                  sessions.setPendingProject(root ?? "");
                  prepare("skill", root ?? "");
                  setView("chat");
                },
              }) : undefined}
              pluginCatalogApi={hasBridge() ? api : undefined}
              memoryWorkspace={titleProjectRoot || settings?.workspaceRoot}
              sessionId={sessions.activeId !== null && titleProjectRoot !== "" ? sessions.activeId : ""}
              permissionWorkspace={titleProjectRoot}
              onClearBrowserData={hasBridge() ? api.browserClearData : undefined}
              onSetTheme={setThemeMode}
              onSetApiKey={hasBridge() ? saveApiKey : undefined}
              onFetchModels={
                hasBridge()
                  ? async (profile) => {
                      const ids = await api.listProviderModels(profile.id);
                      const enriched = await api.enrichModels(profile.name, ids, profile.apiFormat).catch(() => []);
                      return enriched.length > 0
                        ? enriched
                        : ids.map((id) => ({ id, name: id, source: "fetch" as const }));
                    }
                  : undefined
              }
              onMatchModel={
                hasBridge()
                  ? async (profile, modelId) => {
                      // 智能配置：清单/预设命中（source "preset"）才回填表单。
                      const [hit] = await api.enrichModels(profile.name, [modelId], profile.apiFormat);
                      return hit && hit.source === "preset" ? hit : null;
                    }
                  : undefined
              }
              onTestConnection={
                hasBridge() && typeof window.innocencecode?.testProviderConnection === "function"
                  ? (profileId, modelId) => api.testProviderConnection(profileId, modelId)
                  : undefined
              }
              onSaveModelConfiguration={sessionCost.saveModelConfiguration}
              onSaveModelRates={
                hasBridge() && typeof window.innocencecode?.getSessionCost === "function"
                  ? sessionCost.saveModelRates
                  : undefined
              }
              onFeedback={
                hasBridge() ? () => void api.openExternal(ISSUES_URL).catch(() => undefined) : undefined
              }
              dataRoot={dataRoot}
              onChangeDataRoot={() => void changeDataRoot()}
              onOpenOnboarding={() => setShowOnboarding(true)}
              resolvedTheme={resolvedTheme}
            />
          );
        }
        if (nav.view === "automation") {
          return (
            <AutomationView t={t} onBack={nav.backToChat} guardRef={guardRef}
              initialHistoryId={automation.initialHistoryId} onNavigate={automation.navigate} onManageModels={openModelSettings} />
          );
        }
        if (nav.view === "workbench") {
          return (
            <WorkbenchView
              t={t}
              api={hasBridge() ? api : undefined}
              onBack={nav.backToChat}
              onRemoved={forgetWorkbench}
              onOpenChat={(item, prompt) => {
                sessions.setPendingProject(item.dir);
                sessions.newSession();
                prepare("workbench", item.dir, prompt, item);
                setView("chat");
              }}
            />
          );
        }
        if (landing) {
          return (
            <Landing
              t={t}
              appName={APP_NAME}
              pendingProject={sessions.pendingProject}
              branch={landingBranch}
              recentProjects={sessions.recentProjects}
              onPickProject={sessions.setPendingProject}
              onOpenProjectDir={() => void sessions.pickProjectDir()}
              settings={settings}
              streaming={chat.streaming}
              onPatchSettings={patchSettings}
              onSend={(text, attachments) => chat.send(text, attachments)}
              onStop={() => void chat.stop()}
              {...landingInput}
              onManageModels={openModelSettings}
              contextUsage={chat.contextUsage}
            />
          );
        }
        return (
          <TaskRunProvider runs={activeRuns} sessionId={sessions.activeId}>
          <ChatView
            searchMatch={search.match}
            automationOrigin={automation.origin}
            sessionTitle={activeSession?.title}
            onRecoveryApplied={() => setGitTick((tick) => tick + 1)}
            t={t}
            messages={chat.messages}
            historyLoading={chat.historyLoading}
            historyRecovery={chat.historyRecovery}
            streaming={chat.streaming}
            permission={chat.permission}
            pendingPermissions={chat.pendingPermissions}
            permissionNotes={chat.permissionNotes}
            permissionDenialOpen={chat.permissionDenialOpen}
            onPermissionNote={chat.setPermissionNote}
            onPermissionDenialOpen={chat.setPermissionDenialOpen}
            question={chat.question}
            settings={settings}
            workspaceRoot={sessionRoot}
            onPatchSettings={patchSettings}
            onSend={(text, attachments) => chat.send(text, attachments)}
            onEditResend={(messageId, text) => void chat.resend(messageId, text)}
            onStop={() => void chat.stop()}
            onPermissionRespond={(requestId, choice, options) => chat.respondPermission(requestId, choice, options)}
            onQuestionRespond={chat.respondQuestion}
            onReplayRequest={chat.replayRequest}
            activity={activity}
            runsDetail={runsDetail}
            filesDetail={filesDetail}
            todosDetail={todos}
            turnStartedAt={turnStartedAt}
            onOpenDockTab={openPrimaryDockTab}
            onReviewTurn={openTurn}
            onCancelRun={agents.cancelMain}
            onManageModels={openModelSettings}
            onOpenSubagent={clue => agents.task(sessions.activeId ?? "", clue)}
            onOpenFile={openDockFile}
            cost={sessionCost.cost}
            onEditCost={hasBridge() && typeof window.innocencecode?.getSessionCost === "function" ? sessionCost.editCost : undefined}
            isFork={activeSession?.forkedFrom !== undefined}
            sessionId={sessions.activeId ?? undefined}
            composerDrafts={composerDrafts}
            onForkMessage={chat.historyRecovery ? undefined : fork.request}
            forkPending={fork.pending}
            forkInProgress={fork.inProgress}
            contextUsage={chat.contextUsage}
            terminalPanel={
              <TerminalPanel
                t={t}
                open={terminalPanelOpen}
                workspaceRoot={sessionRoot}
                fontSize={settings?.codeFontSize}
                fontFamily={terminalFont}
                onClose={() => setTerminalPanelOpen(false)}
              />
            }
          />
          </TaskRunProvider>
        );
      }}
      overlay={
        <>
          <ForkNotice t={t} notice={fork.notice} />
          {requests.dialog}
          {budgetMenu?.dialog}
          <SearchDialog
            t={t}
            open={search.open}
            sessions={search.sessions}
            search={search.controller}
            commands={[
              {
                id: "new-task",
                label: t("sidebar.nav.newChat"),
                kbd: shortcuts.label("newTask"),
                onSelect: newChat,
              },
              { id: "automation", label: t("sidebar.nav.automation"), onSelect: () => setView("automation") },
              { id: "settings", label: t("sidebar.settings"), onSelect: openSettings },
            ]}
            onSelect={selectSearchResult}
            onClose={search.close}
          />
          {graphRoot !== null && (
            <GitGraphDialog t={t} root={graphRoot} onClose={() => setGraphRoot(null)} />
          )}
          {traceOpen && <CallTraceDialog t={t} messages={chat.messages} onClose={() => setTraceOpen(false)} />}
          {sessionCost.ratesTarget?.sessionId === sessions.activeId && (
            <ModelRatesDialog
              key={sessionCost.ratesTarget.dialogKey}
              t={t}
              model={sessionCost.ratesTarget.model}
              onSave={sessionCost.saveRates}
              onClose={sessionCost.closeRates}
            />
          )}
          {showOnboarding && settings !== null && (
            <OnboardingDialog
              t={t}
              settings={settings}
              onFinish={finishOnboarding}
              onSkip={skipOnboarding}
            />
          )}
        </>
      }
    />
    </QuestionDraftProvider>
    </PendingCardContext.Provider>
    </FileWriteProvider>
    </ShortcutContext.Provider>
  );
}
