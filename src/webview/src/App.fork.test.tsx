// @vitest-environment jsdom
// G-06a WP4：App 只接线会话 ID、草稿、分叉命令和单一全屏提示。
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InnocenceCodeApi, Session } from "../../shared/ipc";
import type { SessionsController } from "./state/useSessions";
import { App } from "./App";

type ForkNoticeProps = {
  t: (key: string) => string;
  notice: { key: string; id: number } | null;
};

type ChatViewProps = {
  sessionId?: string;
  historyRecovery?: { retry: () => void; pending: boolean };
  composerDrafts: unknown;
  onForkMessage?: (messageId: string) => void;
  forkPending: boolean;
  forkInProgress: boolean;
};

const binding = vi.hoisted(() => ({
  activeId: "session-a" as string | null,
  view: "chat" as "chat" | "settings",
  sessionsController: null as SessionsController | null,
  chat: {} as Record<string, unknown>,
  settings: null as Record<string, unknown> | null,
  forkSession: vi.fn(),
  selectView: (_view: "chat" | "settings") => {},
  latest: {} as {
    chat?: ChatViewProps;
    overlay?: React.ReactNode;
  },
  noticeProps: [] as ForkNoticeProps[],
  chatProps: [] as ChatViewProps[],
  createComposerDrafts: vi.fn(),
  bridgeAvailable: true,
}));

const composerDrafts = vi.hoisted(() => ({
  value: { read: vi.fn(() => null), write: vi.fn(), clear: vi.fn(), prune: vi.fn() },
}));

// WP3 的存储已落地；保留调用计数以便验证 App 级单例。
vi.mock("./state/composerDrafts", () => ({
  createComposerDrafts: () => binding.createComposerDrafts(),
}));

vi.mock("./components/chat/ForkNotice", () => ({
  ForkNotice: (props: ForkNoticeProps) => {
    binding.noticeProps.push(props);
    return <div data-testid="mock-fork-notice" data-notice-key={props.notice?.key ?? "none"}>{props.notice?.key}</div>;
  },
}));

vi.mock("./lib/ipc", () => ({
  hasBridge: () => binding.bridgeAvailable,
  api: {
    getAppInfo: vi.fn(async () => ({ version: "0.1.12", platform: "win32", locale: "zh-CN" })),
    getTheme: vi.fn(async () => ({ mode: "dark", resolved: "dark" })),
    onThemeChanged: vi.fn(() => () => {}),
    getDataRoot: vi.fn(async () => ({ path: "D:/Projects/app-data" })),
    getTerminalFont: vi.fn(async () => null),
    listSubagentHistory: vi.fn(async () => []),
    workspaceGitBranch: vi.fn(async () => "main"),
    workspaceGitChanges: vi.fn(async () => ({ changedFiles: 0, additions: 0, deletions: 0, stagedFiles: 0, unstagedFiles: 0 })),
    workspaceGitReviewFiles: vi.fn(async () => ({ files: [] })),
    getSessionCost: vi.fn(async () => ({ turns: [], pricedTurns: 0, totalTurns: 0 })),
    createSession: vi.fn(async () => ({ id: "aux-1" })),
    forkSession: (...args: unknown[]) => binding.forkSession(...args),
    listPermissionRules: vi.fn(async () => ({ ok: true, rules: [] })),
  },
}));

vi.mock("./state/useSessions", async (importOriginal) => {
  const original = await importOriginal<typeof import("./state/useSessions")>();
  return { ...original, useSessions: () => binding.sessionsController! };
});

vi.mock("./state/useSettings", () => ({
  useSettings: () => ({ settings: binding.settings, patch: vi.fn(async () => {}) }),
}));

vi.mock("./state/useSidebarState", () => ({
  useSidebarState: () => ({
    archived: {}, pinned: {}, unread: {}, groups: [],
    archive: vi.fn(), restore: vi.fn(), markUnread: vi.fn(), setPinned: vi.fn(),
    createGroup: vi.fn(), deleteGroup: vi.fn(), moveSessionToGroup: vi.fn(), moveGroupSessionToTop: vi.fn(),
  }),
}));

vi.mock("./state/useSubagentRuns", () => ({
  useSubagentRuns: () => ({ state: { running: [], finished: [] }, hydrate: vi.fn() }),
}));

vi.mock("./state/useProjectChanges", () => ({ useProjectChanges: () => ({}) }));
vi.mock("./state/useChatStream", () => ({ useChatStream: () => binding.chat }));

vi.mock("./components/ChatView", () => ({
  ChatView: (props: ChatViewProps) => {
    binding.chatProps.push(props);
    binding.latest.chat = props;
    return (
      <div
        data-testid="mock-chat-view"
        data-session-id={props.sessionId ?? "none"}
        data-fork-pending={String(props.forkPending)}
        data-fork-in-progress={String(props.forkInProgress)}
      >
        <button onClick={() => props.onForkMessage?.("u1")}>fork message</button>
      </div>
    );
  },
}));

vi.mock("./components/AppShell", () => ({
  AppShell: ({ main, overlay, onViewChange, sidebar, toast, dock }: {
    main: (nav: { view: string }) => React.ReactNode;
    overlay?: React.ReactNode;
    onViewChange: (view: "chat" | "settings") => void;
    sidebar: (dismiss: () => void) => React.ReactNode;
    toast: string | null;
    dock: React.ReactNode;
  }) => {
    binding.latest.overlay = overlay;
    binding.selectView = onViewChange;
    return <div>{sidebar(() => {})}{main({ view: binding.view })}{overlay}{toast}{dock}</div>;
  },
}));

vi.mock("./components/TitleBar", () => ({ TitleBar: () => null }));
vi.mock("./components/TitleBarCommitButton", () => ({ TitleBarCommitButton: () => null }));
vi.mock("./components/EditorLauncher", () => ({ WorkspaceEditorLauncher: () => null }));
vi.mock("./components/Sidebar", () => ({
  Sidebar: ({ onDelete }: { onDelete: (id: string) => void }) => <button onClick={() => onDelete("session-a")}>remove</button>,
}));
vi.mock("./components/Landing", () => ({ Landing: () => null }));
vi.mock("./components/SettingsView", () => ({ SettingsView: () => <div data-testid="mock-settings-view" /> }));
vi.mock("./components/SettingsSidebar", () => ({ SettingsSidebar: () => null }));
vi.mock("./components/AutomationView", () => ({ AutomationView: () => null }));
vi.mock("./components/workbench/WorkbenchView", () => ({ WorkbenchView: () => null }));
vi.mock("./components/SearchDialog", () => ({ SearchDialog: () => null }));
vi.mock("./components/RightDock", () => ({
  RightDock: ({ onCloseTab, onNewTab, tabs }: {
    onCloseTab: (id: string) => void; onNewTab: (kind: string) => void; tabs: { id: string }[];
  }) => (
    <>
      <button onClick={() => onNewTab("aux")}>add aux</button>
      {tabs.map((tab) => <button key={tab.id} onClick={() => onCloseTab(tab.id)}>close {tab.id}</button>)}
    </>
  ),
}));
vi.mock("./components/TerminalPanel", () => ({ TerminalPanel: () => null }));
vi.mock("./components/BrowserView", () => ({ BrowserView: () => null }));
vi.mock("./components/BranchPicker", () => ({ BranchPicker: () => null }));
vi.mock("./components/GitGraphDialog", () => ({ GitGraphDialog: () => null }));
vi.mock("./components/AppMenu", () => ({ AppMenu: () => null }));
vi.mock("./components/CallTraceDialog", () => ({ CallTraceDialog: () => null }));
vi.mock("./components/onboarding/OnboardingDialog", () => ({ OnboardingDialog: () => null }));
vi.mock("./components/settings/ModelRatesDialog", () => ({ ModelRatesDialog: () => null }));

function controller(activeId: string | null): SessionsController {
  return {
    sessions: [
      { id: "session-a", title: "A", workspaceRoot: "D:/Projects/alpha", aux: false } as Session,
      { id: "session-b", title: "B", workspaceRoot: "D:/Projects/beta", aux: false } as Session,
    ],
    activeId,
    pendingProject: "",
    recentProjects: [],
    selectSession: vi.fn(),
    newSession: vi.fn(),
    deleteSession: vi.fn(async () => {}),
    setPendingProject: vi.fn(),
    pickProjectDir: vi.fn(async () => ""),
    ensureSessionForSend: vi.fn(async () => activeId ?? "created"),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  binding.activeId = "session-a";
  binding.view = "chat";
  binding.sessionsController = controller(binding.activeId);
  binding.bridgeAvailable = true;
    binding.chat = {
      messages: [{ id: "u1", role: "user", parts: [], createdAt: 1 }], streaming: false, permission: null, question: null,
    contextUsage: null, send: vi.fn(), resend: vi.fn(), stop: vi.fn(),
    respondPermission: vi.fn(), respondQuestion: vi.fn(),
  };
  binding.settings = {
    profiles: [], activeProfileId: "", activeModel: "", workspaceRoot: "D:/Projects/global",
    permissionMode: "ask", locale: "zh-CN", themeMode: "dark", onboarded: true,
  };
  binding.latest = {};
  binding.noticeProps = [];
  binding.chatProps = [];
  binding.createComposerDrafts.mockImplementation(() => composerDrafts.value);
  binding.forkSession.mockResolvedValue(null);
  window.innocencecode = { forkSession: binding.forkSession } as unknown as InnocenceCodeApi;
});

afterEach(() => {
  cleanup();
  delete (window as { innocencecode?: unknown }).innocencecode;
});

describe("App G-06a WP4 接线", () => {
  it("辅助标签在删除失败时保留，在重试成功后关闭", async () => {
    const remove = vi.mocked(binding.sessionsController!.deleteSession).mockRejectedValueOnce(new Error("private-marker"));
    render(<App />);
    fireEvent.click(screen.getByText("add aux"));
    const close = await screen.findByText("close aux:aux-1");
    fireEvent.click(close);
    expect(await screen.findByText("未能删除会话，请重试。")).toBeVisible();
    expect(remove).toHaveBeenCalledExactlyOnceWith("aux-1");
    expect(close).toBeVisible();
    await act(async () => fireEvent.click(close));
    expect(close).not.toBeInTheDocument();
  });

  it("读取失败时传递重试且不提供分叉，删除失败显示通用错误并保留会话", async () => {
    const historyRecovery = { retry: vi.fn(), pending: false };
    binding.chat.historyRecovery = historyRecovery;
    vi.mocked(binding.sessionsController!.deleteSession).mockRejectedValueOnce(new Error("private-marker"));
    render(<App />);
    await act(async () => {});
    expect(binding.latest.chat?.historyRecovery).toBe(historyRecovery);
    expect(binding.latest.chat?.onForkMessage).toBeUndefined();
    fireEvent.click(screen.getByText("remove"));
    expect(await screen.findByText("未能删除会话，请重试。")).toBeVisible();
    expect(document.body.textContent).not.toContain("private-marker");
    expect(binding.latest.chat?.sessionId).toBe("session-a");
  });

  it("会话页接收活动会话 ID、稳定草稿存储和全局 pending 与来源进度", async () => {
    render(<App />);
    await act(async () => {});
    expect(composerDrafts.value.prune).toHaveBeenCalledExactlyOnceWith(new Set(["session-a", "session-b"]));
    expect(binding.latest.chat?.sessionId).toBe("session-a");
    expect(binding.latest.chat?.composerDrafts).toBe(composerDrafts.value);
    expect(binding.latest.chat?.onForkMessage).toEqual(expect.any(Function));
    expect(binding.latest.chat?.forkPending).toBe(false);
    expect(binding.latest.chat?.forkInProgress).toBe(false);
    expect(binding.createComposerDrafts).toHaveBeenCalledOnce();

    act(() => binding.latest.chat?.onForkMessage?.("u1"));
    expect(binding.forkSession).toHaveBeenCalledExactlyOnceWith("session-a", { upToMessageId: "u1" });
    expect(binding.latest.chat?.forkPending).toBe(true);
    expect(binding.latest.chat?.forkInProgress).toBe(true);
    expect(binding.createComposerDrafts).toHaveBeenCalledOnce();
    expect(binding.latest.chat?.composerDrafts).toBe(composerDrafts.value);
  });

  it("全屏 ForkNotice 只挂载一次并接收失败通知", async () => {
    binding.forkSession.mockResolvedValue(null);
    render(<App />);
    await act(async () => {});
    expect(screen.getAllByTestId("mock-fork-notice")).toHaveLength(1);
    expect(binding.latest.chat?.onForkMessage).toEqual(expect.any(Function));

    await act(async () => binding.latest.chat?.onForkMessage?.("u1"));
    expect(binding.noticeProps.at(-1)?.notice?.key).toBe("chat.fork.failed");
    expect(screen.getByTestId("mock-fork-notice")).toHaveAttribute("data-notice-key", "chat.fork.failed");
  });

  it("设置页仍挂载一次提示，不把分叉命令塞进聊天页", async () => {
    binding.view = "settings";
    render(<App />);
    await act(async () => {});
    expect(screen.getByTestId("mock-settings-view")).toBeInTheDocument();
    expect(binding.chatProps).toHaveLength(0);
    expect(screen.getAllByTestId("mock-fork-notice")).toHaveLength(1);
  });

  it("仅会话列表变化时按权威列表和活动 ID 清理草稿", async () => {
    const view = render(<App />);
    await act(async () => {});
    expect(composerDrafts.value.prune).toHaveBeenCalledExactlyOnceWith(new Set(["session-a", "session-b"]));

    binding.activeId = "session-a";
    binding.view = "settings";
    binding.sessionsController = controller(binding.activeId);
    view.rerender(<App />);
    expect(composerDrafts.value.prune).toHaveBeenCalledOnce();

    binding.sessionsController = { ...controller(binding.activeId), sessions: [binding.sessionsController!.sessions[0]!] };
    view.rerender(<App />);
    expect(composerDrafts.value.prune).toHaveBeenCalledTimes(2);
    expect(composerDrafts.value.prune).toHaveBeenLastCalledWith(new Set(["session-a"]));
  });

  it("空旧列表不能误删活动会话草稿，权威列表到达后再清理", async () => {
    const view = render(<App />);
    await act(async () => {});
    composerDrafts.value.prune.mockClear();
    binding.sessionsController = { ...controller(binding.activeId), sessions: [] };
    view.rerender(<App />);
    expect(composerDrafts.value.prune).toHaveBeenCalledExactlyOnceWith(new Set(["session-a"]));

    binding.sessionsController = controller(binding.activeId);
    view.rerender(<App />);
    expect(composerDrafts.value.prune).toHaveBeenLastCalledWith(new Set(["session-a", "session-b"]));
  });

  it("新建会话不在旧列表时仍保留活动会话草稿", async () => {
    binding.sessionsController = { ...controller("session-new"), sessions: [
      { id: "session-a", title: "A", aux: false } as Session,
    ] };
    render(<App />);
    await act(async () => {});
    expect(composerDrafts.value.prune).toHaveBeenCalledExactlyOnceWith(new Set(["session-a", "session-new"]));
    expect(binding.latest.chat?.sessionId).toBe("session-new");
  });

  it("成功分叉只走现有选择入口，绝不删除新会话", async () => {
    binding.chat = { ...binding.chat, messages: [{ id: "u1", role: "user", parts: [], createdAt: 1 }] };
    binding.forkSession.mockResolvedValue({ id: "session-fork", title: "A · 分叉", forkedFrom: { sessionId: "session-a" }, aux: false } as Session);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "fork message" }));
    await act(async () => {});
    expect(binding.sessionsController?.selectSession).toHaveBeenCalledExactlyOnceWith("session-fork");
    expect(binding.sessionsController?.deleteSession).not.toHaveBeenCalled();
    expect(binding.noticeProps.at(-1)?.notice?.key).toBe("chat.fork.created");
  });

  it("无预加载桥时不请求分叉并显示失败通知", async () => {
    binding.bridgeAvailable = false;
    binding.chat = { ...binding.chat, messages: [{ id: "u1", role: "user", parts: [], createdAt: 1 }] };
    render(<App />);
    await act(async () => binding.latest.chat?.onForkMessage?.("u1"));
    expect(binding.forkSession).not.toHaveBeenCalled();
    expect(binding.sessionsController?.selectSession).not.toHaveBeenCalled();
    expect(binding.noticeProps.at(-1)?.notice?.key).toBe("chat.fork.failed");
  });

  it("来源页显示进度，切换其他会话后只保留全局 pending", async () => {
    let resolveFork!: (session: Session | null) => void;
    binding.forkSession.mockReturnValue(new Promise<Session | null>((resolve) => { resolveFork = resolve; }));
    binding.chat = { ...binding.chat, messages: [{ id: "u1", role: "user", parts: [], createdAt: 1 }] };
    const view = render(<App />);
    act(() => binding.latest.chat?.onForkMessage?.("u1"));
    expect(binding.latest.chat?.forkPending).toBe(true);
    expect(binding.latest.chat?.forkInProgress).toBe(true);

    binding.activeId = "session-b";
    binding.sessionsController = controller(binding.activeId);
    view.rerender(<App />);
    expect(binding.latest.chat?.forkPending).toBe(true);
    expect(binding.latest.chat?.forkInProgress).toBe(false);

    binding.activeId = "session-a";
    binding.sessionsController = controller(binding.activeId);
    view.rerender(<App />);
    expect(binding.latest.chat?.forkInProgress).toBe(false);
    await act(async () => resolveFork({ id: "session-fork", title: "A · 分叉", forkedFrom: { sessionId: "session-a" }, aux: false } as Session));
    expect(binding.sessionsController?.selectSession).not.toHaveBeenCalled();
    expect(binding.noticeProps.at(-1)?.notice?.key).toBe("chat.fork.createdElsewhere");
  });

  it("无桥或路由拆除后迟到成功不导航", async () => {
    let resolveFork!: (session: Session | null) => void;
    binding.forkSession.mockReturnValue(new Promise<Session | null>((resolve) => { resolveFork = resolve; }));
    binding.chat = { ...binding.chat, messages: [{ id: "u1", role: "user", parts: [], createdAt: 1 }] };
    const view = render(<App />);
    act(() => binding.latest.chat?.onForkMessage?.("u1"));
    binding.bridgeAvailable = false;
    view.rerender(<App />);
    await act(async () => resolveFork({ id: "session-fork", title: "A · 分叉", forkedFrom: { sessionId: "session-a" }, aux: false } as Session));
    expect(binding.sessionsController?.selectSession).not.toHaveBeenCalled();
    expect(binding.noticeProps.at(-1)?.notice?.key).toBe("chat.fork.createdElsewhere");
  });
});
