import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handles: new Map<string, (...args: unknown[]) => unknown>(),
  forkSession: vi.fn(),
  broadcastSessions: vi.fn(),
  broadcastSidebar: vi.fn(),
  isSessionRunning: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { getVersion: vi.fn(), getLocale: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => mocks.handles.set(channel, handler)),
  },
}));
vi.mock("./sessions", () => ({
  listSessions: vi.fn(),
  getSidebarState: vi.fn(),
  createSession: vi.fn(),
  forkSession: mocks.forkSession,
  deleteSession: vi.fn(),
  listMessages: vi.fn(),
  appendMessage: vi.fn(),
  archiveSession: vi.fn(),
  pinSession: vi.fn(),
  reorderSessions: vi.fn(),
  moveSession: vi.fn(),
  reorderSidebarContainers: vi.fn(),
  upsertSidebarGroup: vi.fn(),
  deleteSidebarGroup: vi.fn(),
  setSidebarGroupCollapsed: vi.fn(),
}));
vi.mock("./harnessGlue", () => ({
  isSessionRunning: mocks.isSessionRunning,
  testProviderConnection: vi.fn(),
  getCommittedHarnessSettings: vi.fn(),
  getHarnessSettings: vi.fn(),
  getPluginInventory: vi.fn(),
  getAgentModes: vi.fn(),
  getSkillCatalog: vi.fn(),
  generateAutomationCandidate: vi.fn(),
  confirmAutomation: vi.fn(),
  updateAutomation: vi.fn(),
  deleteAutomation: vi.fn(),
  listAutomations: vi.fn(),
  triggerAutomation: vi.fn(),
  listProviderModelsById: vi.fn(),
  pickWorkspace: vi.fn(),
  respondPermission: vi.fn(),
  sendChatTurn: vi.fn(),
  setHarnessSettings: vi.fn(),
  stopChatTurn: vi.fn(),
  updateProviderApiKey: vi.fn(),
  disposeSession: vi.fn(),
}));
vi.mock("./sessionEvents", () => ({
  broadcastSessions: mocks.broadcastSessions,
  broadcastSidebar: mocks.broadcastSidebar,
}));
vi.mock("./theme", () => ({ broadcastTheme: vi.fn(), getTheme: vi.fn(), setTheme: vi.fn() }));
vi.mock("./mcpImport", () => ({ discoverMcpFile: vi.fn(), importMcpServers: vi.fn(), parseMcpImport: vi.fn() }));
vi.mock("./mcpAuthorization", () => ({ authorizeWorkspaceRoot: vi.fn() }));
vi.mock("./skillDiscovery", () => ({ discoverExternalSkills: vi.fn(), importSkill: vi.fn() }));
vi.mock("./appWindow", () => ({ getMainWindow: vi.fn() }));
vi.mock("./menu", () => ({ popupMenu: vi.fn() }));
vi.mock("./logger", () => ({ logger: { info: vi.fn() } }));

import { IPC } from "../shared/ipc";
import { registerIpcHandlers } from "./ipc";

const parentId = "parent-1";
const options = { upToMessageId: "user-1" };
const fork = {
  id: "fork-1",
  title: "Parent · 分叉",
  createdAt: 1,
  updatedAt: 1,
  messageCount: 1,
  forkedFrom: { sessionId: parentId, messageId: options.upToMessageId },
};

describe("session fork IPC", () => {
  beforeEach(() => {
    mocks.handles.clear();
    vi.resetAllMocks();
    mocks.isSessionRunning.mockReturnValue(false);
    registerIpcHandlers();
  });

  it("refuses a fork when the source session is running", async () => {
    mocks.isSessionRunning.mockReturnValueOnce(true);

    await expect(mocks.handles.get(IPC.sessionFork)!({}, parentId, options)).rejects.toThrow("session is streaming");
    expect(mocks.isSessionRunning).toHaveBeenCalledExactlyOnceWith(parentId);
    expect(mocks.forkSession).not.toHaveBeenCalled();
    expect(mocks.broadcastSessions).not.toHaveBeenCalled();
    expect(mocks.broadcastSidebar).not.toHaveBeenCalled();
  });

  it("checks the idle guard immediately before creating the fork with the requested cut", async () => {
    mocks.forkSession.mockResolvedValueOnce(fork);

    await expect(mocks.handles.get(IPC.sessionFork)!({}, parentId, options)).resolves.toEqual(fork);
    expect(mocks.isSessionRunning).toHaveBeenCalledExactlyOnceWith(parentId);
    expect(mocks.forkSession).toHaveBeenCalledExactlyOnceWith(parentId, options);
    expect(mocks.isSessionRunning.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.forkSession.mock.invocationCallOrder[0]!,
    );
    expect(mocks.broadcastSessions).toHaveBeenCalledOnce();
    expect(mocks.broadcastSidebar).toHaveBeenCalledOnce();
  });

  it("does not fall back to the whole history for an invalid explicit cut", async () => {
    mocks.forkSession.mockResolvedValueOnce(undefined);

    await expect(mocks.handles.get(IPC.sessionFork)!({}, parentId, { upToMessageId: "missing" })).resolves.toBeNull();
    expect(mocks.forkSession).toHaveBeenCalledExactlyOnceWith(parentId, { upToMessageId: "missing" });
    expect(mocks.broadcastSessions).not.toHaveBeenCalled();
    expect(mocks.broadcastSidebar).not.toHaveBeenCalled();
  });

  it("does not broadcast or create another fork when creation fails", async () => {
    mocks.forkSession.mockRejectedValueOnce(new Error("fork storage failed"));

    await expect(mocks.handles.get(IPC.sessionFork)!({}, parentId, options)).rejects.toThrow("fork storage failed");
    expect(mocks.forkSession).toHaveBeenCalledExactlyOnceWith(parentId, options);
    expect(mocks.broadcastSessions).not.toHaveBeenCalled();
    expect(mocks.broadcastSidebar).not.toHaveBeenCalled();
  });

  it("broadcasts only after the new fork is fully created", async () => {
    const events: string[] = [];
    let finishFork!: (session: typeof fork) => void;
    const creation = new Promise<typeof fork>((resolve) => { finishFork = resolve; });
    mocks.broadcastSessions.mockImplementationOnce(() => { events.push("sessions"); });
    mocks.broadcastSidebar.mockImplementationOnce(() => { events.push("sidebar"); });
    mocks.forkSession.mockImplementationOnce(() => {
      events.push("create");
      return creation;
    });
    const pending = mocks.handles.get(IPC.sessionFork)!({}, parentId, options);

    await Promise.resolve();
    expect(events).toEqual(["create"]);
    finishFork(fork);
    await expect(pending).resolves.toEqual(fork);
    expect(events).toEqual(["create", "sessions", "sidebar"]);
  });
});
