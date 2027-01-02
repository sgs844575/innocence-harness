// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InnocenceCodeApi, Session } from "../../shared/ipc";
import { App } from "./App";

const sessionBinding = vi.hoisted(() => ({ controller: null as null | Record<string, unknown>, failed: vi.fn() }));
const bridge = vi.hoisted(() => ({
  listSessions: vi.fn(),
  onSessionsChanged: vi.fn(),
  listMessages: vi.fn(),
  getHarnessSettings: vi.fn(),
  setHarnessSettings: vi.fn(),
  listPendingQuestions: vi.fn(),
  chatPendingPermissions: vi.fn(),
  queryContextUsage: vi.fn(),
  getAppInfo: vi.fn(),
  getTheme: vi.fn(),
  setTheme: vi.fn(),
  onThemeChanged: vi.fn(),
  getDataRoot: vi.fn(),
  getTerminalFont: vi.fn(),
  listSubagentHistory: vi.fn(),
  workspaceGitBranch: vi.fn(),
  workspaceGitChanges: vi.fn(),
  workspaceGitReviewFiles: vi.fn(),
  listPermissionRules: vi.fn(),
}));

vi.mock("./lib/ipc", () => ({ hasBridge: () => true, api: bridge }));

vi.mock("./state/useSessions", async (importOriginal) => {
  const original = await importOriginal<typeof import("./state/useSessions")>();
  return {
    ...original,
    useSessions: () => sessionBinding.controller,
  };
});

vi.mock("./state/useSidebarState", () => ({
  useSidebarState: () => ({
    archived: {},
    pinned: {},
    unread: {},
    groups: [],
    archive: vi.fn(),
    restore: vi.fn(),
    markUnread: vi.fn(),
    setPinned: vi.fn(),
    createGroup: vi.fn(),
    deleteGroup: vi.fn(),
    moveSessionToGroup: vi.fn(),
    moveGroupSessionToTop: vi.fn(),
  }),
}));


vi.mock("./state/useProjectChanges", () => ({
  useProjectChanges: () => ({}),
}));

vi.mock("./state/useChatStream", () => ({
  useChatStream: () => ({
    messages: [],
    streaming: false,
    permission: null,
    question: null,
    contextUsage: null,
    send: vi.fn(),
    resend: vi.fn(),
    stop: vi.fn(),
    respondPermission: vi.fn(),
    respondQuestion: vi.fn(),
  }),
}));

vi.mock("./components/ChatView", () => ({
  ChatView: () => <div data-testid="mock-chat-view" />,
}));

vi.mock("./components/SettingsView", () => ({
  SettingsView: (props: { onSetTheme: (mode: "light") => void; section: string; sessionId?: string; permissionWorkspace?: string; onPatchPermissionSettings?: (patch: { permissionClassifier: boolean }) => Promise<void> }) => (
    <div
      data-testid="mock-settings-view"
      data-section={props.section}
      data-session-id={props.sessionId ?? "missing"}
      data-permission-workspace={props.permissionWorkspace ?? "missing"}
    >
      <button onClick={() => props.onSetTheme("light")}>切换主题</button>
      <button onClick={() => props.onPatchPermissionSettings?.({ permissionClassifier: true }).catch(sessionBinding.failed)}>启用预审</button>
    </div>
  ),
}));

vi.mock("./components/AppShell", () => ({
  AppShell: ({ main, toast, overlay }: {
    main: (nav: { view: string }) => React.ReactNode; toast?: string; overlay?: React.ReactNode;
  }) => (
    <div>{main({ view: "settings" })}{overlay}{toast && <div role="alert">{toast}</div>}</div>
  ),
}));

vi.mock("./components/TitleBar", () => ({ TitleBar: () => null }));
vi.mock("./components/TitleBarCommitButton", () => ({ TitleBarCommitButton: () => null }));
vi.mock("./components/EditorLauncher", () => ({ WorkspaceEditorLauncher: () => null }));
vi.mock("./components/Sidebar", () => ({ Sidebar: () => null }));
vi.mock("./components/Landing", () => ({ Landing: () => null }));
vi.mock("./components/SettingsSidebar", () => ({ SettingsSidebar: () => null }));
vi.mock("./components/AutomationView", () => ({ AutomationView: () => null }));
vi.mock("./components/workbench/WorkbenchView", () => ({ WorkbenchView: () => null }));
vi.mock("./components/SearchDialog", () => ({ SearchDialog: () => null }));
vi.mock("./components/RightDock", () => ({ RightDock: () => null }));
vi.mock("./components/TerminalPanel", () => ({ TerminalPanel: () => null }));
vi.mock("./components/BrowserView", () => ({ BrowserView: () => null }));
vi.mock("./components/BranchPicker", () => ({ BranchPicker: () => null }));
vi.mock("./components/GitGraphDialog", () => ({ GitGraphDialog: () => null }));
vi.mock("./components/AppMenu", () => ({ AppMenu: () => null }));
vi.mock("./components/CallTraceDialog", () => ({ CallTraceDialog: () => null }));
vi.mock("./components/onboarding/OnboardingDialog", () => ({
  OnboardingDialog: ({ onFinish }: { onFinish: (value: Record<string, string>) => void }) =>
    <button onClick={() => onFinish({ themeMode: "light", permissionMode: "ask", locale: "en-US" })}>完成引导</button>,
}));

const settings = {
  profiles: [],
  activeProfileId: "",
  activeModel: "",
  workspaceRoot: "D:/Projects/global-fallback",
  permissionMode: "ask",
  locale: "zh-CN",
  themeMode: "dark",
  onboarded: true,
};

function controller(activeId: string, sessions: Session[]) {
  return {
    sessions,
    activeId,
    pendingProject: "",
    recentProjects: [],
    selectSession: vi.fn(),
    newSession: vi.fn(),
    deleteSession: vi.fn(),
    setPendingProject: vi.fn(),
    pickProjectDir: vi.fn(),
    ensureSessionForSend: vi.fn(async () => activeId),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionBinding.controller = controller("session-a", [
    { id: "session-a", title: "A", workspaceRoot: "D:/Projects/alpha", aux: false } as Session,
    { id: "session-b", title: "B", workspaceRoot: "D:/Projects/beta", aux: false } as Session,
    { id: "session-empty", title: "Empty", aux: false } as Session,
  ]);
  bridge.getAppInfo.mockResolvedValue({ version: "0.1.12", platform: "win32", locale: "zh-CN" });
  bridge.setTheme.mockResolvedValue(undefined);
  bridge.getTheme.mockResolvedValue({ mode: "dark", resolved: "dark" });
  bridge.onThemeChanged.mockReturnValue(() => {});
  bridge.getHarnessSettings.mockResolvedValue(settings);
  bridge.setHarnessSettings.mockResolvedValue(settings);
  bridge.getDataRoot.mockResolvedValue({ path: "D:/Projects/app-data" });
  bridge.getTerminalFont.mockResolvedValue(null);
  bridge.listMessages.mockResolvedValue([]);
  bridge.listPendingQuestions.mockResolvedValue([]);
  bridge.chatPendingPermissions.mockResolvedValue([]);
  bridge.queryContextUsage.mockResolvedValue(null);
  bridge.listSubagentHistory.mockResolvedValue([]);
  bridge.workspaceGitBranch.mockResolvedValue("main");
  bridge.workspaceGitChanges.mockResolvedValue({ changedFiles: 0, additions: 0, deletions: 0, stagedFiles: 0, unstagedFiles: 0 });
  bridge.workspaceGitReviewFiles.mockResolvedValue({ files: [] });
  bridge.listPermissionRules.mockResolvedValue({ ok: true, project: "alpha", file: "D:/Projects/alpha/.innocence/config.json", rules: [] });
  window.innocencecode = bridge as unknown as InnocenceCodeApi;
});

afterEach(() => {
  cleanup();
  delete (window as { innocencecode?: unknown }).innocencecode;
});

describe("App 设置提交", () => {
  it("无法保存主题时保持原外观，提示设置失败且不泄漏内部异常", async () => {
    bridge.setHarnessSettings.mockRejectedValueOnce(new Error("private-fixture"));
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "切换主题" }));
    expect(bridge.setHarnessSettings).toHaveBeenCalledExactlyOnceWith({ themeMode: "light" });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("未能保存设置");
    expect(alert).not.toHaveTextContent("private-fixture");
    expect(bridge.setTheme).not.toHaveBeenCalled();
  });

  it("引导的主题、语言、权限和完成标记一次提交，避免部分写入", async () => {
    bridge.getHarnessSettings.mockResolvedValueOnce({ ...settings, onboarded: false });
    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "完成引导" }));
    expect(bridge.setHarnessSettings).toHaveBeenCalledExactlyOnceWith({
      themeMode: "light", permissionMode: "ask", locale: "en-US", onboarded: true,
    });
    expect(bridge.setTheme).not.toHaveBeenCalled();
  });
});

describe("App 权限设置绑定", () => {
  it("预审开关只提交单项补丁，并把保存失败交给权限页", async () => {
    const failure = new Error("settings unavailable");
    bridge.setHarnessSettings.mockRejectedValueOnce(failure);
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "启用预审" }));
    expect(bridge.setHarnessSettings).toHaveBeenCalledWith({ permissionClassifier: true });
    await waitFor(() => expect(sessionBinding.failed).toHaveBeenCalledWith(failure));
  });

  it("权限分区使用会话自身项目根，不取全局工作区", () => {
    render(<App />);
    const view = screen.getByTestId("mock-settings-view");
    expect(view).toHaveAttribute("data-session-id", "session-a");
    expect(view).toHaveAttribute("data-permission-workspace", "D:/Projects/alpha");
    expect(view).toHaveAttribute("data-section", "general");
  });

  it("无绑定项目的会话按约定传空 sessionId", () => {
    const sessions: Session[] = [{ id: "session-empty", title: "Empty", aux: false } as Session];
    sessionBinding.controller = controller("session-empty", sessions);
    render(<App />);
    const view = screen.getByTestId("mock-settings-view");
    expect(view).toHaveAttribute("data-session-id", "");
    expect(view).toHaveAttribute("data-permission-workspace", "");
    expect(view).toHaveAttribute("data-section", "general");
  });
});
