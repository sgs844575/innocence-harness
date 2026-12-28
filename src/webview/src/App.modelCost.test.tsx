// @vitest-environment jsdom
// G-03a 渲染层接线：独立测试目标、显式单价保存、轮级编辑与不抢焦点。
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage, HarnessSettings, InnocenceCodeApi, ProviderProfile, Session, SessionCostEstimate, TurnCostEstimate } from "../../shared/ipc";
import type { HarnessSettingsPatch } from "../../shared/settingsPatch";
import type { ModelConnectionResult, ModelPrices } from "../../shared/modelConnectionIpc";
import type { SessionsController } from "./state/useSessions";
import type { ModelInfo } from "../../shared/ipc";
import { App } from "./App";
import { patchUiState } from "./state/uiState";

type ShellMain = (nav: { view: string }) => React.ReactNode;

const binding = vi.hoisted(() => ({
  activeId: "session-a" as string | null,
  view: "settings" as "settings" | "chat",
  sessions: [] as Session[],
  chat: {} as Record<string, unknown>,
  settings: null as HarnessSettings | null,
  failed: vi.fn(),
  sessionsController: null as SessionsController | null,
  patchSettings: null as null | ((patch: HarnessSettingsPatch) => Promise<void>),
  profiles: [] as ProviderProfile[],
  setActiveSession: (_id: string) => {},
  setView: (_view: "settings" | "chat") => {},
  latest: {} as {
    chat?: Record<string, unknown>;
    settings?: Record<string, unknown>;
    shell?: { main?: ShellMain; overlay?: React.ReactNode };
    rates?: { model: ModelInfo; onSave: (prices: ModelPrices) => Promise<void>; onClose: () => void };
  },
}));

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
  onThemeChanged: vi.fn(),
  getDataRoot: vi.fn(),
  getTerminalFont: vi.fn(),
  listSubagentHistory: vi.fn(),
  workspaceGitBranch: vi.fn(),
  workspaceGitChanges: vi.fn(),
  workspaceGitReviewFiles: vi.fn(),
  listPermissionRules: vi.fn(),
  getSessionCost: vi.fn(),
  testProviderConnection: vi.fn(),
  listProviderModels: vi.fn(),
  enrichModels: vi.fn(),
}));

vi.mock("./lib/ipc", () => ({ hasBridge: () => true, api: bridge }));

vi.mock("./state/useSessions", async (importOriginal) => {
  const original = await importOriginal<typeof import("./state/useSessions")>();
  return { ...original, useSessions: () => binding.sessionsController! };
});

vi.mock("./state/useSettings", () => ({
  useSettings: () => ({ settings: binding.settings, patch: binding.patchSettings! }),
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
  ChatView: (props: Record<string, unknown>) => {
    binding.latest.chat = props;
    const cost = props.cost as SessionCostEstimate | undefined;
    return (
      <div data-testid="mock-chat-view" data-is-fork={String(props.isFork === true)}>
        <span data-testid="cost-total">{cost?.amount ?? "unavailable"}</span>
        {cost?.turns?.map((turn) => (
          <button key={turn.messageId} onClick={() => (props.onEditCost as (turn: TurnCostEstimate) => void)?.(turn)}>
            edit {turn.messageId}
          </button>
        ))}
      </div>
    );
  },
}));

vi.mock("./components/SettingsView", () => ({
  SettingsView: (props: Record<string, unknown>) => {
    binding.latest.settings = props;
    return (
      <div data-testid="mock-settings-view">
        <button onClick={() => (props.onFetchModels as (profile: ProviderProfile) => Promise<unknown>)?.(binding.profiles[0]!).catch(binding.failed)}>拉取模型</button>
        <button onClick={() => (props.onTestConnection as (profileId: string, modelId: string) => Promise<ModelConnectionResult>)?.(binding.profiles[0]!.id, binding.profiles[0]!.models[0]!.id).catch(binding.failed)}>测试目标</button>
        <button onClick={() => (props.onSaveModelRates as (profileId: string, modelId: string, prices: ModelPrices) => Promise<void>)?.(binding.profiles[0]!.id, binding.profiles[0]!.models[0]!.id, { priceInput: 4, priceCachedInput: 1, priceOutput: 10 }).catch(binding.failed)}>保存单价</button>
      </div>
    );
  },
}));

vi.mock("./components/settings/ModelRatesDialog", () => ({
  ModelRatesDialog: (props: { model: ProviderProfile["models"][number]; onSave: (prices: ModelPrices) => Promise<void>; onClose: () => void }) => {
    const { model, onSave, onClose } = props;
    binding.latest.rates = { model, onSave, onClose };
    return (
      <div role="dialog" aria-label="model-rates">
        <span>{model.name ?? model.id}</span>
        <button onClick={() => onSave({ priceInput: 4, priceCachedInput: 1, priceOutput: 10 }).catch(binding.failed)}>保存弹窗单价</button>
        <button onClick={onClose}>关闭单价</button>
      </div>
    );
  },
}));

vi.mock("./components/AppShell", () => ({
  AppShell: ({ main, overlay, onViewChange }: { main: (nav: { view: string }) => React.ReactNode; overlay?: React.ReactNode; onViewChange?: (view: "settings" | "chat") => void }) => {
    binding.latest.shell = { main, overlay };
    binding.setView = (view) => onViewChange?.(view);
    return <div>{main({ view: binding.view })}{overlay}</div>;
  },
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
vi.mock("./components/onboarding/OnboardingDialog", () => ({ OnboardingDialog: () => null }));

const prices = { priceInput: 4, priceCachedInput: 1, priceOutput: 10 };
const profiles: ProviderProfile[] = [{
  id: "provider-a", name: "Provider A", kind: "openai", apiKey: "", baseURL: "", enabled: true,
  models: [
    { id: "model-a", name: "Model A", source: "manual" },
    { id: "model-b", name: "Model B", source: "manual" },
  ],
}, {
  id: "provider-b", name: "Provider B", kind: "openai", apiKey: "", baseURL: "", enabled: true,
  models: [{ id: "model-a", name: "Model A", source: "manual" }],
}];

const turn = (messageId: string, providerId: string, modelId: string, amount = 0.00225): TurnCostEstimate => ({
  messageId, providerId, modelId, status: "priced", amount, editable: true,
  inputTokens: 500, cachedInputTokens: 250, outputTokens: 100,
});

function sessionController(activeId: string | null, sessions: Session[] = []) {
  return {
    sessions, activeId, pendingProject: "", recentProjects: [],
    selectSession: vi.fn(), newSession: vi.fn(), deleteSession: vi.fn(),
    setPendingProject: vi.fn(), pickProjectDir: vi.fn(),
    ensureSessionForSend: vi.fn(async () => activeId ?? "created"),
  };
}

function renderSettings() {
  return render(<Harness />);
}

function Harness(): React.JSX.Element {
  const [sessionId, setSessionId] = useState(binding.activeId);
  binding.setActiveSession = setSessionId;
  return <App key={sessionId ?? "landing"} />;
}

async function switchToChat() {
  binding.view = "chat";
  await act(async () => binding.setView("chat"));
}

beforeEach(() => {
  vi.clearAllMocks();
  binding.activeId = "session-a";
  binding.view = "settings";
  patchUiState({ shellView: "settings" });
  binding.setActiveSession = (_id: string) => {};
  binding.setView = (_view: "settings" | "chat") => {};
  binding.sessions = [
    { id: "session-a", title: "A", workspaceRoot: "D:/Projects/alpha", aux: false } as Session,
    { id: "session-b", title: "B", workspaceRoot: "D:/Projects/beta", aux: false } as Session,
  ];
  binding.sessionsController = sessionController(binding.activeId, binding.sessions);
  binding.profiles = profiles;
  binding.chat = {
    messages: [], streaming: false, permission: null, question: null,
    contextUsage: null, send: vi.fn(), resend: vi.fn(), stop: vi.fn(),
    respondPermission: vi.fn(), respondQuestion: vi.fn(),
  };
  binding.settings = {
    profiles, activeProfileId: "provider-a", activeModel: "model-a", workspaceRoot: "D:/Projects/global",
    permissionMode: "ask", locale: "zh-CN", themeMode: "dark", onboarded: true,
  };
  binding.patchSettings = vi.fn(async (patch: HarnessSettingsPatch) => {
    binding.settings = { ...binding.settings!, ...patch };
  });
  binding.latest = {};
  bridge.getAppInfo.mockResolvedValue({ version: "0.1.12", platform: "win32", locale: "zh-CN" });
  bridge.getTheme.mockResolvedValue({ mode: "dark", resolved: "dark" });
  bridge.onThemeChanged.mockReturnValue(() => {});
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
  bridge.getSessionCost.mockResolvedValue({ turns: [], pricedTurns: 0, totalTurns: 0 });
  bridge.testProviderConnection.mockResolvedValue({ ok: true, modelId: "model-a", latencyMs: 12 });
  bridge.listProviderModels.mockResolvedValue(["model-c"]);
  bridge.enrichModels.mockResolvedValue([]);
  window.innocencecode = bridge as unknown as InnocenceCodeApi;
});

afterEach(() => {
  cleanup();
  delete (window as { innocencecode?: unknown }).innocencecode;
  bridge.getSessionCost = vi.fn().mockResolvedValue({ turns: [], pricedTurns: 0, totalTurns: 0 });
  bridge.testProviderConnection = vi.fn().mockResolvedValue({ ok: true, modelId: "model-a", latencyMs: 12 });
});

describe("App G-03a 接线", () => {
  it("等待历史读取成功后再拉取费用，重试恢复空会话也触发查询", async () => {
    binding.chat.historyLoading = true;
    const view = renderSettings();
    await switchToChat();
    expect(bridge.getSessionCost).not.toHaveBeenCalled();
    binding.chat.historyLoading = false;
    binding.chat.historyRecovery = { pending: false, retry: vi.fn() };
    view.rerender(<Harness />);
    expect(bridge.getSessionCost).not.toHaveBeenCalled();
    binding.chat.historyRecovery = undefined;
    view.rerender(<Harness />);
    await waitFor(() => expect(binding.latest.chat?.cost).toMatchObject({ totalTurns: 0 }));
    expect(bridge.getSessionCost).toHaveBeenCalledExactlyOnceWith("session-a");
  });

  it("测试连接使用独立传入的配置和模型，不改变会话选择", async () => {
    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: "测试目标" }));
    await waitFor(() => expect(bridge.testProviderConnection).toHaveBeenCalledWith("provider-a", "model-a"));
    expect(binding.patchSettings).not.toHaveBeenCalled();
  });

  it("保存单价只写 modelRates，设置回读后刷新当前会话估算", async () => {
    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: "保存单价" }));
    await waitFor(() => expect(binding.patchSettings).toHaveBeenCalledWith({
      modelRates: { profileId: "provider-a", modelId: "model-a", prices },
    }));
    await waitFor(() => expect(bridge.getSessionCost).toHaveBeenCalledWith("session-a"));
    expect(binding.settings?.activeProfileId).toBe("provider-a");
    expect(binding.settings?.activeModel).toBe("model-a");
  });

  it("轮级编辑按 providerId 与 modelId 定位模型并打开单价弹窗", async () => {
    bridge.getSessionCost.mockResolvedValue({
      turns: [turn("m1", "provider-a", "model-b"), turn("m2", "provider-b", "model-a")],
      pricedTurns: 2, totalTurns: 2, amount: 0.0045,
    });
    binding.chat = {
      ...binding.chat,
      messages: [
        { id: "m1", role: "assistant", parts: [], createdAt: 1, completion: {} },
        { id: "m2", role: "assistant", parts: [], createdAt: 2, completion: {} },
      ],
    };
    renderSettings();
    await switchToChat();
    fireEvent.click(await screen.findByRole("button", { name: "edit m2" }));
    expect(screen.getByRole("dialog", { name: "model-rates" })).toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "model-rates" })).toHaveTextContent("Model A");
  });

  it("缺少会话模型时不猜测同名价格，也不打开编辑弹窗", async () => {
    bridge.getSessionCost.mockResolvedValue({
      turns: [{ ...turn("m1", "provider-a", "model-a"), editable: false }],
      pricedTurns: 0, totalTurns: 1,
    });
    binding.chat = { ...binding.chat, messages: [{ id: "m1", role: "assistant", parts: [], createdAt: 1, completion: {} }] };
    renderSettings();
    await switchToChat();
    fireEvent.click(await screen.findByRole("button", { name: "edit m1" }));
    expect(screen.queryByRole("dialog", { name: "model-rates" })).not.toBeInTheDocument();
  });

  it("同一模型的另一个轮次关闭后，焦点回到实际触发的按钮", async () => {
    bridge.getSessionCost.mockResolvedValue({
      turns: [turn("m1", "provider-a", "model-a"), turn("m2", "provider-a", "model-a")],
      pricedTurns: 2, totalTurns: 2, amount: 0.0045,
    });
    binding.chat = {
      ...binding.chat,
      messages: [
        { id: "m1", role: "assistant", parts: [], createdAt: 1, completion: {} },
        { id: "m2", role: "assistant", parts: [], createdAt: 2, completion: {} },
      ],
    };
    binding.view = "chat";
    renderSettings();
    await switchToChat();
    const first = await screen.findByRole("button", { name: "edit m1" });
    const second = screen.getByRole("button", { name: "edit m2" });
    first.focus();
    fireEvent.click(first);
    fireEvent.click(screen.getByRole("button", { name: "关闭单价" }));
    await waitFor(() => expect(first).toHaveFocus());

    second.focus();
    fireEvent.click(second);
    fireEvent.click(screen.getByRole("button", { name: "关闭单价" }));
    await waitFor(() => expect(second).toHaveFocus());
  });

  it("单价保存成功后关闭弹窗并刷新估算", async () => {
    bridge.getSessionCost.mockResolvedValue({
      turns: [turn("m1", "provider-a", "model-a")], pricedTurns: 1, totalTurns: 1, amount: 0.00225,
    });
    binding.chat = { ...binding.chat, messages: [{ id: "m1", role: "assistant", parts: [], createdAt: 1, completion: {} }] };
    binding.view = "chat";
    renderSettings();
    await switchToChat();
    fireEvent.click(await screen.findByRole("button", { name: "edit m1" }));
    const callsBefore = bridge.getSessionCost.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "保存弹窗单价" }));
    binding.latest.rates = undefined;
    await waitFor(() => expect(binding.patchSettings).toHaveBeenCalledWith({
      modelRates: { profileId: "provider-a", modelId: "model-a", prices },
    }));
    await waitFor(() => expect(bridge.getSessionCost.mock.calls.length).toBeGreaterThan(callsBefore));
  });

  it("保存成功后只关闭本次弹窗，不关闭切换会话后新开的弹窗", async () => {
    bridge.getSessionCost.mockResolvedValue({
      turns: [turn("m1", "provider-a", "model-a")], pricedTurns: 1, totalTurns: 1, amount: 0.00225,
    });
    binding.chat = { ...binding.chat, messages: [{ id: "m1", role: "assistant", parts: [], createdAt: 1, completion: {} }] };
    let resolveSave!: () => void;
    binding.patchSettings = vi.fn(() => new Promise<void>((resolve) => { resolveSave = resolve; }));
    renderSettings();
    await switchToChat();
    fireEvent.click(await screen.findByRole("button", { name: "edit m1" }));
    const firstSave = binding.latest.rates!.onSave;
    fireEvent.click(screen.getByRole("button", { name: "保存弹窗单价" }));

    binding.activeId = "session-b";
    binding.view = "chat";
    binding.chat = { ...binding.chat, messages: [{ id: "m1", role: "assistant", parts: [], createdAt: 1, completion: {} }] };
    binding.sessionsController = sessionController("session-b", binding.sessions);
    await act(async () => binding.setActiveSession("session-b"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "model-rates" })).not.toBeInTheDocument());
    fireEvent.click(await screen.findByRole("button", { name: "edit m1" }));
    expect(binding.latest.rates?.onSave).not.toBe(firstSave);
    const secondSave = binding.latest.rates!.onSave;
    expect(screen.getByRole("dialog", { name: "model-rates" })).toBeInTheDocument();

    await act(async () => resolveSave());
    expect(binding.latest.rates?.onSave).toBe(secondSave);
    expect(screen.getByRole("dialog", { name: "model-rates" })).toBeInTheDocument();
  });

  it("切换会话清除单价弹窗", async () => {
    bridge.getSessionCost.mockResolvedValue({
      turns: [turn("m1", "provider-a", "model-a")], pricedTurns: 1, totalTurns: 1, amount: 0.00225,
    });
    binding.chat = { ...binding.chat, messages: [{ id: "m1", role: "assistant", parts: [], createdAt: 1, completion: {} }] };
    renderSettings();
    await switchToChat();
    fireEvent.click(await screen.findByRole("button", { name: "edit m1" }));
    expect(screen.getByRole("dialog", { name: "model-rates" })).toBeInTheDocument();
    binding.activeId = "session-b";
    binding.view = "chat";
    binding.sessionsController = sessionController("session-b", binding.sessions);
    await act(async () => binding.setActiveSession("session-b"));
    expect(screen.queryByRole("dialog", { name: "model-rates" })).not.toBeInTheDocument();
  });

  it("拉取模型清单失败不会被 App 吞掉，交由模型设置页处理", async () => {
    const failure = new Error("catalog unavailable");
    bridge.listProviderModels.mockRejectedValueOnce(failure);
    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: "拉取模型" }));
    await waitFor(() => expect(binding.failed).toHaveBeenCalledWith(failure));
  });

  it("完成、重发和切回读取的轮边界刷新估算，流式增量不逐次请求", async () => {
    binding.chat = {
      ...binding.chat, streaming: false,
      messages: [{ id: "u1", role: "user", parts: [], createdAt: 1 }, { id: "a1", role: "assistant", parts: [], createdAt: 2, completion: {} }],
    };
    binding.view = "chat";
    const firstRender = renderSettings();
    await switchToChat();
    await waitFor(() => expect(bridge.getSessionCost).toHaveBeenCalledWith("session-a"));
    const completedCalls = bridge.getSessionCost.mock.calls.length;
    firstRender.unmount();

    binding.chat = {
      ...binding.chat,
      messages: [{ id: "u2", role: "user", parts: [], createdAt: 3 }, { id: "a2", role: "assistant", parts: [], createdAt: 4 }],
    };
    renderSettings();
    await waitFor(() => expect(bridge.getSessionCost.mock.calls.length).toBeGreaterThan(completedCalls));
    expect(binding.latest.chat?.cost).toBeDefined();
  });

  it("分叉会话向 ChatView 传递 isFork 标记", async () => {
    binding.sessions = [{ id: "session-a", title: "Fork", forkedFrom: { sessionId: "parent" } } as Session];
    binding.sessionsController = sessionController("session-a", binding.sessions);
    renderSettings();
    await switchToChat();
    expect(screen.getByTestId("mock-chat-view")).toHaveAttribute("data-is-fork", "true");
  });

  it("新分叉只采用宿主对已完成轮次的估算，不把复制历史再计一次", async () => {
    const copied = { id: "inherited-a1", role: "assistant", parts: [], createdAt: 1, streaming: false } as ChatMessage;
    const completed = {
      id: "new-a1", role: "assistant", parts: [], createdAt: 3, streaming: false,
      completion: { finishReason: "stop", aborted: false },
    } as ChatMessage;
    bridge.getSessionCost.mockResolvedValue({
      turns: [turn("new-a1", "provider-a", "model-a")], pricedTurns: 1, totalTurns: 1, amount: 0.00225,
    });
    binding.view = "chat";
    binding.chat = { ...binding.chat, messages: [copied, completed] };
    renderSettings();
    await switchToChat();
    await waitFor(() => expect(binding.latest.chat?.cost).toMatchObject({ pricedTurns: 1, totalTurns: 1 }));
    expect((binding.latest.chat?.cost as { turns: TurnCostEstimate[] }).turns.map((item) => item.messageId)).toEqual(["new-a1"]);
    expect(screen.queryByRole("button", { name: "edit inherited-a1" })).not.toBeInTheDocument();
  });

  it("旧桥缺少费用与连接成员时仍可渲染聊天和设置，不调用缺失成员", async () => {
    delete (bridge as unknown as Record<string, unknown>).getSessionCost;
    delete (bridge as unknown as Record<string, unknown>).testProviderConnection;
    renderSettings();
    await switchToChat();
    expect(binding.latest.chat?.cost).toBeUndefined();
    expect(binding.latest.chat?.onEditCost).toBeUndefined();
    binding.view = "settings";
    await act(async () => binding.setView("settings"));
    expect(binding.latest.settings?.onTestConnection).toBeUndefined();
    expect(binding.latest.settings?.onSaveModelRates).toBeUndefined();
    expect(screen.getByTestId("mock-settings-view")).toBeInTheDocument();
  });
});
