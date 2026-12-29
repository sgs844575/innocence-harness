import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handles: new Map<string, (...args: unknown[]) => unknown>(),
  sender: { isDestroyed: () => false, mainFrame: {} },
  archiveSession: vi.fn(),
  invalidate: vi.fn(),
  pinSession: vi.fn(),
  reorderSessions: vi.fn(),
  moveSession: vi.fn(),
  reorderSidebarContainers: vi.fn(),
  broadcastSidebar: vi.fn(),
  generateAutomationCandidate: vi.fn(),
  confirmAutomation: vi.fn(),
  updateAutomation: vi.fn(),
  setAutomationEnabled: vi.fn(),
  deleteAutomation: vi.fn(),
  listAutomations: vi.fn(),
  triggerAutomation: vi.fn(),
  runAutomationOnce: vi.fn(),
  respondPermission: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { getVersion: vi.fn(), getLocale: vi.fn() },
  ipcMain: { handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => mocks.handles.set(channel, handler)) },
}));
vi.mock("./sessions", () => ({
  listSessions: vi.fn(), getSidebarState: vi.fn(), createSession: vi.fn(), deleteSession: vi.fn(), listMessages: vi.fn(), appendMessage: vi.fn(),
  archiveSession: mocks.archiveSession, pinSession: mocks.pinSession, reorderSessions: mocks.reorderSessions, moveSession: mocks.moveSession, reorderSidebarContainers: mocks.reorderSidebarContainers,
  upsertSidebarGroup: vi.fn(), deleteSidebarGroup: vi.fn(), setSidebarGroupCollapsed: vi.fn(),
}));
vi.mock("./harnessGlue", () => ({
  pendingApprovalHost: { invalidate: mocks.invalidate },
  testProviderConnection: vi.fn(),
  setAutomationEnabled: mocks.setAutomationEnabled,
  runAutomationOnce: mocks.runAutomationOnce,
  getCommittedHarnessSettings: vi.fn(), getHarnessSettings: vi.fn(), getPluginInventory: vi.fn(), generateAutomationCandidate: mocks.generateAutomationCandidate, confirmAutomation: mocks.confirmAutomation, updateAutomation: mocks.updateAutomation, deleteAutomation: mocks.deleteAutomation, listAutomations: mocks.listAutomations, triggerAutomation: mocks.triggerAutomation, listProviderModelsById: vi.fn(), pickWorkspace: vi.fn(), respondPermission: mocks.respondPermission, sendChatTurn: vi.fn(), setHarnessSettings: vi.fn(), stopChatTurn: vi.fn(), updateProviderApiKey: vi.fn(), disposeSession: vi.fn(),
}));
vi.mock("./sessionEvents", () => ({ broadcastSessions: vi.fn(), broadcastSidebar: mocks.broadcastSidebar }));
vi.mock("./theme", () => ({ broadcastTheme: vi.fn(), getTheme: vi.fn(), setTheme: vi.fn() }));
vi.mock("./mcpImport", () => ({ discoverMcpFile: vi.fn(), importMcpServers: vi.fn(), parseMcpImport: vi.fn() }));
vi.mock("./mcpAuthorization", () => ({ authorizeWorkspaceRoot: vi.fn() }));
vi.mock("./skillDiscovery", () => ({ discoverExternalSkills: vi.fn(), importSkill: vi.fn() }));
vi.mock("./appWindow", () => ({ getMainWindow: () => ({ webContents: mocks.sender }) }));
vi.mock("./menu", () => ({ popupMenu: vi.fn() }));
vi.mock("./logger", () => ({ logger: { info: vi.fn() } }));

import { IPC } from "../shared/ipc";
import { registerIpcHandlers } from "./ipc";

describe("sidebar mutation IPC durability", () => {
  beforeEach(() => {
    mocks.handles.clear();
    vi.clearAllMocks();
    registerIpcHandlers();
  });

  it("does not send the provider exception back when fetching models fails", async () => {
    const { listProviderModelsById } = await import("./harnessGlue");
    vi.mocked(listProviderModelsById).mockRejectedValueOnce(new Error("private provider details"));
    await expect(mocks.handles.get(IPC.settingsModelsList)!({}, "p")).rejects.toThrow(/^Could not fetch models$/);
  });

  it("routes model probes by saved identity and prices turns with the committed profile", async () => {
    const { testProviderConnection, getCommittedHarnessSettings } = await import("./harnessGlue");
    const { listMessages } = await import("./sessions");
    const probe = mocks.handles.get(IPC.settingsTestConnection)!;
    const estimate = mocks.handles.get(IPC.sessionCost)!;
    vi.mocked(testProviderConnection).mockResolvedValue({ ok: true, modelId: "b", latencyMs: 12 });
    await expect(probe({}, "p", "b")).resolves.toEqual({ ok: true, modelId: "b", latencyMs: 12 });
    expect(testProviderConnection).toHaveBeenCalledExactlyOnceWith("p", "b");
    vi.mocked(getCommittedHarnessSettings).mockResolvedValue({ profiles: [{ id: "p", models: [
      { id: "a", priceInput: 4, priceCachedInput: 1, priceOutput: 10 },
      { id: "b", priceInput: 2, priceCachedInput: 0.5, priceOutput: 6 },
    ] }] } as never);
    vi.mocked(listMessages).mockReturnValue(["a", "b"].map((id) => ({
      id, role: "assistant", createdAt: 1, parts: [],
      completion: { providerId: "p", modelId: id, finishReason: "stop", aborted: false, usage: { inputTokens: 500, cachedInputTokens: 250, outputTokens: 100 } },
    })));
    const costs = await estimate({}, "chat") as { amount: number; pricedTurns: number; totalTurns: number };
    expect(listMessages).toHaveBeenCalledWith("chat");
    expect(costs).toMatchObject({ pricedTurns: 2, totalTurns: 2 });
    expect(costs.amount).toBeCloseTo(0.003475, 12);
  });

  it("归档和取消归档均撤销该会话之前核对的许可", () => {
    const handler = mocks.handles.get(IPC.sidebarArchive);
    handler?.({}, "s1", true);
    handler?.({}, "s1", false);
    expect(mocks.invalidate.mock.calls).toEqual([["s1"], ["s1"]]);
  });

  it("propagates a failed sidebar mutation without publishing sidebar state", () => {
    mocks.archiveSession.mockImplementation(() => { throw new Error("sidebar state was not saved"); });
    const handler = mocks.handles.get(IPC.sidebarArchive);

    expect(() => handler?.({}, "s1", true)).toThrow("sidebar state was not saved");
    expect(mocks.broadcastSidebar).not.toHaveBeenCalled();
  });

  it("routes pin toggles through the sidebar store and broadcasts the new state", () => {
    const handler = mocks.handles.get(IPC.sidebarPin);
    handler?.({}, "s1", true);
    expect(mocks.pinSession).toHaveBeenCalledWith("s1", true);
    expect(mocks.broadcastSidebar).toHaveBeenCalledOnce();
  });

  it("propagates a failed pin mutation without publishing sidebar state", () => {
    mocks.pinSession.mockImplementation(() => { throw new Error("sidebar state was not saved"); });
    const handler = mocks.handles.get(IPC.sidebarPin);

    expect(() => handler?.({}, "s1", true)).toThrow("sidebar state was not saved");
    expect(mocks.broadcastSidebar).not.toHaveBeenCalled();
  });

  it("rejects invalid permission choices and unknown request ids", async () => {
    mocks.respondPermission.mockImplementation((requestId: string) => {
      if (requestId === "missing") throw new Error("permission request not found");
    });
    const handler = mocks.handles.get(IPC.chatPermissionRespond)!;
    await expect(handler({}, "missing", "allow")).rejects.toThrow("permission request not found");
    await expect(handler({}, "p1", "invalid")).rejects.toThrow("invalid permission choice");
  });
  it("validates approval options before forwarding and preserves the original denial note", async () => {
    const respond = mocks.handles.get(IPC.chatPermissionRespond)!;
    const note = "  先核对范围。\n保留这行。  ";
    mocks.respondPermission.mockResolvedValue({ ok: false, reasonCode: "stale" });
    await expect(respond({}, "p", "deny", { note, save: { token: "preview" } })).resolves.toEqual({ ok: false, reasonCode: "stale" });
    expect(mocks.respondPermission).toHaveBeenCalledWith("p", "deny", { note, save: { token: "preview" } });
    for (const [choice, options] of [
      ["allow", { note }], ["deny", { note: 4 }], ["allowSession", { save: { token: "x" } }],
      ["allow", { save: { token: "x", spec: "Read" } }], ["deny", { root: "user" }], ["allow", null],
    ]) {
      await expect(respond({}, "p", choice, options)).rejects.toThrow("invalid permission");
    }
    expect(mocks.respondPermission).toHaveBeenCalledTimes(1);
    for (const channel of [IPC.chatPendingPermissions, IPC.permissionRulePreview, IPC.permissionRulesList, IPC.permissionRuleRevoke]) {
      expect(mocks.handles.has(channel)).toBe(true);
    }
  });
  const automationEvent = { sender: mocks.sender, senderFrame: mocks.sender.mainFrame };
  it("启停指令仅转发任务编号和目标状态，不触发完整定义更新", async () => {
    mocks.setAutomationEnabled.mockResolvedValue({ id: "one", enabled: false });
    const result = await mocks.handles.get(IPC.automationUpdate)?.(automationEvent, {
      op: "setEnabled", id: "one", enabled: false, name: "stale", candidate: {}, targetSessionId: "stale",
    });
    expect(result).toEqual({ id: "one", enabled: false });
    expect(mocks.setAutomationEnabled).toHaveBeenCalledWith("one", false);
    expect(mocks.updateAutomation).not.toHaveBeenCalled();
  });

  it("启停和删除将空闲确认与具体在途编号分别传入宿主", async () => {
    for (const expected of [null, "active"]) {
      await mocks.handles.get(IPC.automationUpdate)?.(automationEvent, {
        op: "setEnabled", id: "entry", enabled: false, expectedUpdatedAt: 23, expectedActiveRunId: expected,
      });
      await mocks.handles.get(IPC.automationDelete)?.(automationEvent, "entry", 23, expected);
      expect(mocks.setAutomationEnabled).toHaveBeenLastCalledWith("entry", false, 23, expected);
      expect(mocks.deleteAutomation).toHaveBeenLastCalledWith("entry", 23, expected);
    }
  });

  it("拒绝其他文档并隔离服务异常，不由界面指定执行来源", async () => {
    const generate = mocks.handles.get(IPC.automationCandidate)!;
    await expect(generate({ ...automationEvent, senderFrame: {} }, "test")).rejects.toThrow("Invalid message source");
    expect(mocks.generateAutomationCandidate).not.toHaveBeenCalled();
    mocks.generateAutomationCandidate.mockRejectedValueOnce(new Error("secret details"));
    await expect(generate(automationEvent, "test")).rejects.toThrow(/^Automation request failed$/);
    for (const channel of [IPC.automationSave, IPC.automationHistory, IPC.automationLocate, IPC.automationRunOnce]) {
      await expect(mocks.handles.get(channel)!({}, "test")).rejects.toThrow("Invalid message source");
    }
  });

  it("routes automation candidate, confirmation, list, and trigger through typed handlers", async () => {
    const once = { id: "automation-1", sessionId: "s1", updatedAt: 1 };
    mocks.runAutomationOnce.mockResolvedValueOnce({ status: "cancelled" });
    await expect(mocks.handles.get(IPC.automationRunOnce)?.(automationEvent, once)).resolves.toEqual({ status: "cancelled" });
    expect(mocks.runAutomationOnce).toHaveBeenCalledExactlyOnceWith(once);
    mocks.generateAutomationCandidate.mockResolvedValue({ candidate: true });
    mocks.confirmAutomation.mockResolvedValue({ id: "automation-1" });
    mocks.updateAutomation.mockResolvedValue({ id: "automation-1" });
    mocks.deleteAutomation.mockReturnValue(true);
    mocks.listAutomations.mockResolvedValue([]);
    mocks.triggerAutomation.mockResolvedValue(undefined);

    await mocks.handles.get(IPC.automationCandidate)?.(automationEvent, "review tasks");
    await mocks.handles.get(IPC.automationConfirm)?.(automationEvent, { candidate: { ok: true }, name: "Review", targetSessionId: "s1" });
    const edit = { id: "automation-1", candidate: { ok: true }, name: "Updated", targetSessionId: "s1", enabled: false };
    await expect(mocks.handles.get(IPC.automationUpdate)?.(automationEvent, edit)).rejects.toThrow();
    expect(mocks.updateAutomation).not.toHaveBeenCalled();
    await mocks.handles.get(IPC.automationUpdate)?.(automationEvent, { ...edit, expectedUpdatedAt: 23 });
    await mocks.handles.get(IPC.automationDelete)?.(automationEvent, "automation-1");
    await mocks.handles.get(IPC.automationList)?.(automationEvent);
    await mocks.handles.get(IPC.automationTrigger)?.(automationEvent, { id: "automation-1", trigger: "manual", sessionId: "s1", routeId: "main" });

    expect(mocks.generateAutomationCandidate).toHaveBeenCalledWith("review tasks");
    expect(mocks.confirmAutomation).toHaveBeenCalledWith({ ok: true }, "Review", "s1");
    expect(mocks.updateAutomation).toHaveBeenCalledWith("automation-1", { ok: true }, "Updated", "s1", false, 23);
    expect(mocks.deleteAutomation).toHaveBeenCalledWith("automation-1");
    expect(mocks.listAutomations).toHaveBeenCalledOnce();
    expect(mocks.triggerAutomation).toHaveBeenCalledWith({ id: "automation-1", trigger: "manual", sessionId: "s1", routeId: "main" });
  });
});
