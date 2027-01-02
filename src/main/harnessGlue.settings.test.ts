import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type RuntimeOptions } from "@innocenceharness/harness-electron";
import { IPC } from "../shared/ipc";
import { autoDownloadEnabled, getHarnessSettings, initHarness, pendingApprovalHost } from "./harnessGlue";
import { registerIpcHandlers } from "./ipc";
import { toSettingsMirror } from "./settingsMirror";

const host = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  read: vi.fn<() => Promise<string>>(),
  write: vi.fn(),
  open: vi.fn(),
  credentials: { read: vi.fn(), write: vi.fn(), delete: vi.fn() },
  error: vi.fn(),
  theme: vi.fn(),
  broadcast: vi.fn(),
  send: vi.fn(),
  browser: vi.fn(),
  tray: vi.fn(),
  awake: vi.fn(),
  inventory: vi.fn(),
  compose: vi.fn(),
  refresh: vi.fn(),
  currentSettings: undefined as RuntimeOptions["settings"] | undefined,
  runtime: undefined as RuntimeOptions | undefined,
  contextUsage: vi.fn(),
  append: vi.fn(),
  truncate: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { isPackaged: false, getLocale: () => "en-US", getName: () => "Test" },
  ipcMain: { handle: (id: string, fn: (...args: unknown[]) => unknown) => host.handlers.set(id, fn) },
  dialog: {},
  Notification: { isSupported: () => false },
  powerMonitor: { getSystemIdleTime: () => 0, on: vi.fn(), removeListener: vi.fn() },
  shell: {},
}));
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
  default: { readFile: host.read },
}));
vi.mock("./writeSettingsAtomic", () => ({ writeSettingsAtomic: host.write }));
vi.mock("@innocenceharness/secure-storage-node", () => ({ openSecureStorage: host.open }));
vi.mock("./credentialStore", () => ({ createCredentialStore: () => host.credentials }));
vi.mock("./appDataRoot", () => ({ appDataRoot: () => "fixture" }));
vi.mock("./appWindow", () => ({ getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: host.send } }) }));
vi.mock("./theme", () => ({ setTheme: host.theme, broadcastTheme: host.broadcast }));
vi.mock("./tray", () => ({ applyCloseToTray: host.tray }));
vi.mock("./powerBlocker", () => ({ applyKeepAwake: host.awake }));
vi.mock("./browserSession", () => ({ applyBrowserEnabled: host.browser }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: host.error } }));
vi.mock("./pluginBoot", () => ({ createSessionComposition: (options: { currentSettings?: RuntimeOptions["settings"] }) => {
  host.currentSettings = options.currentSettings;
  return { pluginInventory: host.inventory, composePlugins: host.compose };
} }));
vi.mock("@innocenceharness/harness-electron", async (original) => {
  const source = await original<typeof import("@innocenceharness/harness-electron")>();
  return {
    ...source,
    HarnessRuntime: class extends source.HarnessRuntime {
      constructor(options: RuntimeOptions) {
        super(options);
        host.runtime = options;
      }
      refreshSettings(previous: ReturnType<RuntimeOptions["settings"]>) {
        host.refresh(previous, host.runtime!.settings());
      }
    },
  };
});
vi.mock("./sessions", () => ({
  createdInCurrentStore: (id: string) => id === "chat",
  readableSession: (id: string) => id === "chat" ? { id, createdAt: 1, workspaceRoot: "saved" } : undefined,
  runtimeTranscriptFileFor: vi.fn(), sessionSubagentHistoryFile: vi.fn(), listMessages: vi.fn(() => []),
  getSession: vi.fn(), listSessions: vi.fn(() => []), getContextUsage: host.contextUsage, updateContextUsage: vi.fn(),
  createSession: vi.fn(), deleteSession: vi.fn(), appendMessage: host.append, updateMessage: vi.fn(),
  adoptMessageId: vi.fn(), truncateMessagesFrom: host.truncate,
}));

const missing = () => Object.assign(new Error("unavailable"), { code: "ENOENT" });
const invoke = async (channel: string, ...args: unknown[]) => host.handlers.get(channel)!({}, ...args);
const read = () => invoke(IPC.settingsGet);
const patch = () => invoke(IPC.settingsSet, { uiFontSize: 16 });
const key = () => invoke(IPC.settingsApiKeySet, "one", "draft-fixture");
const unavailable = /^Settings are unavailable$/;
const saved = {
  themeMode: "light", closeToTray: true, keepAwake: true, browserEnabled: false,
  workspaceRoot: "saved", pluginToggles: { notes: false },
  profiles: [{ id: "one", enabled: true, apiKeyRef: "keys/one" }],
};

beforeAll(() => registerIpcHandlers());
beforeEach(() => {
  vi.resetAllMocks();
  host.inventory.mockResolvedValue([]);
  const values = new Map([["keys/one", "saved-fixture"]]);
  host.credentials.read.mockImplementation(async (ref) => values.get(ref));
  host.credentials.write.mockImplementation(async (_id, value) => {
    values.set("keys/new", value);
    return "keys/new";
  });
});

describe("宿主设置恢复", () => {
  it("分组开关独立跨设置桥保存，旧文件偏好不随新增开关或整轮摘要变动", async () => {
    host.read.mockResolvedValue(JSON.stringify(saved));
    await initHarness();
    await expect(read()).resolves.toMatchObject({ groupFileChanges: false, groupRepeatedTools: true });
    await invoke(IPC.settingsSet, { groupRepeatedTools: false });
    await invoke(IPC.settingsSet, { aggregateResponse: true });
    const persisted = host.write.mock.calls.at(-1)![1] as string;
    const preferences = { groupFileChanges: false, groupRepeatedTools: false, aggregateResponse: true };
    expect(JSON.parse(persisted)).toMatchObject(preferences);
    host.read.mockResolvedValue(persisted);
    await initHarness();
    await expect(read()).resolves.toMatchObject(preferences);
  });

  it("按完整会话计量快照播种，内部累计不经查询接口暴露", async () => {
    const snapshot = {
      inputTokens: 0, cacheOnly: true,
      breakdown: { systemPrompt: 0, skills: 0, systemTools: 0, mcpTools: 0, messages: 0, other: 0 },
      cache: { inputTokens: 0, cachedInputTokens: 0, coverage: { version: 1, requests: 1, reported: 0 } },
    };
    host.contextUsage.mockImplementation((_id, options) => options?.includeCacheOnly ? snapshot : null);
    expect(host.runtime!.contextUsageBaseFor!("chat")).toEqual(snapshot);
    await expect(invoke(IPC.contextUsageQuery, "chat", { includeCacheOnly: true })).resolves.toBeNull();
    expect(host.contextUsage).toHaveBeenLastCalledWith("chat");
  });

  it("已提交的预检与插件设置变更会撤回旧核对，保存失败和纯显示修改不影响许可", async () => {
    host.read.mockResolvedValue(JSON.stringify({ ...saved, permissionClassifier: false }));
    await initHarness();
    const revoke = vi.spyOn(pendingApprovalHost, "invalidate");
    try {
      host.write.mockRejectedValueOnce(new Error("fixture"));
      await expect(invoke(IPC.settingsSet, { permissionClassifier: true })).rejects.toThrow();
      await patch();
      expect(revoke).not.toHaveBeenCalled();
      await invoke(IPC.settingsSet, { permissionClassifier: true });
      await invoke(IPC.settingsSet, { permissionClassifier: false });
      await invoke(IPC.settingsSet, { pluginToggleChanges: { notes: true } });
      expect(revoke).toHaveBeenCalledTimes(3);
    } finally { revoke.mockRestore(); }
  });
  it("配置与凭据只有落盘成功才同步到活动路由，解析器始终读取已提交的选择", async () => {
    host.read.mockResolvedValue(JSON.stringify({ ...saved, permissionMode: "ask" }));
    await initHarness();
    expect(host.runtime!.liveSettings).toBe(true);
    expect(host.currentSettings?.()).toBe(host.runtime!.settings());
    host.write.mockRejectedValueOnce(new Error("fixture"));
    await expect(invoke(IPC.settingsSet, { permissionMode: "plan" })).rejects.toThrow();
    expect(host.refresh).not.toHaveBeenCalled();
    expect(host.currentSettings?.().permissionMode).toBe("ask");
    await invoke(IPC.settingsSet, { permissionMode: "plan" });
    expect(host.refresh).toHaveBeenCalledOnce();
    expect(host.refresh.mock.calls[0].map((s) => s.permissionMode)).toEqual(["ask", "plan"]);
    expect(host.currentSettings?.().permissionMode).toBe("plan");
    host.write.mockRejectedValueOnce(new Error("fixture"));
    await expect(key()).rejects.toThrow();
    expect(host.refresh).toHaveBeenCalledOnce();
    expect(host.currentSettings?.().profiles[0].apiKey).toBe("saved-fixture");
    await key();
    expect(host.refresh).toHaveBeenCalledTimes(2);
    expect(host.refresh.mock.calls[1].map((s) => s.profiles[0].apiKey)).toEqual(["saved-fixture", "draft-fixture"]);
    expect(host.currentSettings?.()).toBe(host.runtime!.settings());
  });

  it("模型参数通过设置通道保存、失败重试和重启回读，凭据仍单独保存", async () => {
    host.read.mockResolvedValue(JSON.stringify(saved));
    await initHarness();
    const model = {
      id: "custom", source: "manual", name: "测试", contextWindow: 8192, maxInput: 7000, maxOutput: 2048,
      inputModalities: ["text", "audio"], outputModalities: ["text"], nativeCapabilities: ["audio"],
      capabilities: ["reasoning", "streaming"], reasoningEfforts: ["off", "deep"], defaultReasoningEffort: "deep",
      reasoningTokenBudget: 500, reasoningParamMap: { deep: "strong" }, priceOutput: 0,
      customParameters: { temperature: 0, nested: [null, false, { extra: "fixture-value" }] },
    };
    const add = () => invoke(IPC.settingsSet, {
      modelConfiguration: { op: "add", profileId: "one", models: [model] },
    });
    host.write.mockRejectedValueOnce(new Error("fixture failure"));
    await expect(add()).rejects.toThrow("Could not save settings");
    expect(getHarnessSettings().profiles[0].models).toHaveLength(0);
    await expect(add()).resolves.toMatchObject({ profiles: [{ models: [{ ...model, tools: false, audio: true }] }] });
    const persisted = host.write.mock.calls.at(-1)![1] as string;
    expect(persisted).not.toContain("saved-fixture");
    host.read.mockResolvedValue(persisted);
    host.write.mockClear();
    await initHarness();
    expect(host.write).not.toHaveBeenCalled();
    await expect(read()).resolves.toMatchObject({ profiles: [{ models: [model], apiKeyRef: "keys/one" }] });
    await expect(invoke(IPC.settingsSet, {
      modelConfiguration: { op: "edit", profileId: "one", modelId: "custom", changes: { customParameters: null } },
    })).resolves.toMatchObject({ profiles: [{ models: [{ reasoningTokenBudget: 500 }] }] });
    expect(getHarnessSettings().profiles[0].models[0].customParameters).toBeUndefined();
    expect(JSON.stringify(host.error.mock.calls)).not.toContain("fixture-value");
  });

  it("构建中的会话始终按同一份设置组装插件，后续修改仅供下次构建", async () => {
    host.read.mockResolvedValue(JSON.stringify(saved));
    await initHarness();
    const runtime = host.runtime!;
    const snapshot = runtime.settings();
    await invoke(IPC.settingsSet, { pluginToggleChanges: { notes: true }, permissionMode: "full" });
    expect(runtime.settings().pluginToggles?.notes).toBe(true);
    host.compose.mockRejectedValueOnce(new Error("fixture stop"));
    await expect(runtime.pluginsForSession({
      settings: snapshot, workspaceRoot: "saved", sessionId: "chat", messageId: "m", routeId: "main",
      scope: { invocationId: "instance", toolName: "session" }, toolIndex: { get: () => undefined },
    })).rejects.toThrow("fixture stop");
    expect(host.compose.mock.calls[0]?.[1]).toEqual({ notes: false });
    expect(host.compose.mock.calls[0]?.[2] === snapshot).toBe(true);
  });

  it("首次运行缺少文件时使用默认设置，之后可正常创建文件", async () => {
    host.read.mockRejectedValue(missing());
    await initHarness();
    await expect(read()).resolves.toEqual(toSettingsMirror(DEFAULT_SETTINGS));
    expect(autoDownloadEnabled()).toBe(true);
    await expect(patch()).resolves.toMatchObject({ uiFontSize: 16 });
    expect(host.read).toHaveBeenCalledOnce();
    expect(host.write).toHaveBeenCalledOnce();
  });

  it.each([true, false])("设置不可读时暂停自动下载，恢复后使用偏好 %s", async (autoDownloadUpdates) => {
    host.read.mockResolvedValueOnce("{").mockResolvedValue(JSON.stringify({ ...saved, autoDownloadUpdates }));
    await initHarness();
    expect(autoDownloadEnabled()).toBe(false);
    expect(host.read).toHaveBeenCalledOnce();
    await expect(read()).resolves.toMatchObject({ autoDownloadUpdates });
    expect(autoDownloadEnabled()).toBe(autoDownloadUpdates);
    const next = !autoDownloadUpdates;
    await invoke(IPC.settingsSet, { autoDownloadUpdates: next });
    expect(autoDownloadEnabled()).toBe(next);
  });

  it("已验证的双份凭据只迁移一次，重启后仍可编辑原值", async () => {
    const original = { ...saved, profiles: [{ ...saved.profiles[0], apiKey: "saved-fixture" }] };
    host.read.mockResolvedValue(JSON.stringify(original));
    await initHarness();
    expect(host.write).toHaveBeenCalledOnce();
    const disk = host.write.mock.calls[0]![1] as string;
    expect(disk.includes("saved-fixture")).toBe(false);
    expect(JSON.parse(disk).profiles[0].apiKeyRef).toBe("keys/one");
    host.read.mockResolvedValue(disk);
    await initHarness();
    await initHarness();
    expect(host.write).toHaveBeenCalledOnce();
    expect(host.credentials.write).not.toHaveBeenCalled();
    await expect(read()).resolves.toMatchObject({ profiles: [{ apiKey: "saved-fixture" }] });
  });

  it("旧副本与有效引用冲突时，普通设置变更保留副本，显式换密钥后才移除", async () => {
    const original = { ...saved, profiles: [{ ...saved.profiles[0], apiKey: "prior-fixture" }] };
    host.read.mockResolvedValue(JSON.stringify(original));
    await initHarness();
    expect(host.write).not.toHaveBeenCalled();
    await expect(patch()).resolves.toMatchObject({ profiles: [{ apiKey: "saved-fixture" }] });
    expect(JSON.parse(host.write.mock.calls[0]![1]).profiles[0].apiKey === "prior-fixture").toBe(true);
    await key();
    await patch();
    expect(host.write.mock.calls.slice(1).some(([, value]) => value.includes("-fixture"))).toBe(false);
  });

  it("替换失败时保留旧内存、偏好和凭据，下一次写入可恢复", async () => {
    host.read.mockResolvedValue(JSON.stringify({ ...saved, autoDownloadUpdates: false }));
    await initHarness();
    const original = await read();
    host.write.mockRejectedValueOnce(new Error("locked")).mockRejectedValueOnce(new Error("locked"));
    await expect(invoke(IPC.settingsSet, { autoDownloadUpdates: true })).rejects.toThrow("Could not save settings");
    await expect(key()).rejects.toThrow("Could not save provider key");
    expect(autoDownloadEnabled()).toBe(false);
    await expect(read()).resolves.toEqual(original);
    expect(host.credentials.delete).toHaveBeenCalledExactlyOnceWith("keys/new");
    await expect(key()).resolves.toMatchObject({ profiles: [{ apiKey: "draft-fixture" }] });
    expect(host.credentials.delete).toHaveBeenLastCalledWith("keys/one");
    expect(host.write.mock.calls.some(([, value]) => /draft-fixture|saved-fixture/.test(value))).toBe(false);
  });

  it.each([
    "{", "null", "[]", "false", '{"profiles":{}}', '{"profiles":[{"name":"missing-id"}]}',
    '{"profiles":[{"id":"  "}]}', '{"profiles":[{"id":"one","name":"A"},{"id":"one","name":"B"}]}',
  ])(
    "文件损坏时拒绝展示默认值和覆盖文件，坏输入 %s", async (raw) => {
      host.read.mockResolvedValue(raw);
      await initHarness();
      expect(getHarnessSettings()).toEqual(toSettingsMirror(DEFAULT_SETTINGS));
      expect(() => host.runtime!.settings()).toThrow(unavailable);
      await expect(read()).rejects.toThrow(unavailable);
      await expect(patch()).rejects.toThrow(unavailable);
      await expect(key()).rejects.toThrow(unavailable);
      expect(host.open).not.toHaveBeenCalled();
      expect(host.write).not.toHaveBeenCalled();
    },
  );

  it.each([IPC.chatSend, IPC.chatResend])("读取失败期间 %s 不得追加消息或截断已有回复", async (channel) => {
    host.read.mockResolvedValue("{");
    host.append.mockImplementation(() => { throw new Error("unexpected append"); });
    await initHarness();
    await expect(invoke(channel, "session", "message", "edited")).rejects.toThrow(unavailable);
    expect(host.append).not.toHaveBeenCalled();
    expect(host.truncate).not.toHaveBeenCalled();
  });

  it("拒绝会写出重复配置编号的排序，后续仍能保存到唯一目标", async () => {
    host.read.mockResolvedValue(JSON.stringify(saved));
    await initHarness();
    host.open.mockClear();
    await expect(invoke(IPC.settingsSet, { providerProfiles: { order: ["one", "one"] } })).rejects.toThrow();
    expect(host.open).not.toHaveBeenCalled();
    expect(host.write).not.toHaveBeenCalled();
    await expect(key()).resolves.toMatchObject({ profiles: [{ id: "one", apiKey: "draft-fixture" }] });
    expect(host.write).toHaveBeenCalledOnce();
  });

  it("暂时不可读时费用查询不触发恢复，不按默认开关加载插件，文件消失也继续保护", async () => {
    host.read.mockRejectedValueOnce(Object.assign(new Error("private-fixture"), { code: "EACCES" }))
      .mockRejectedValueOnce(missing());
    await initHarness();
    await expect(invoke(IPC.sessionCost, "session")).rejects.toThrow(unavailable);
    await expect(invoke(IPC.pluginsList)).rejects.toThrow(unavailable);
    expect(host.inventory).not.toHaveBeenCalled();
    expect(host.read).toHaveBeenCalledOnce();
    await expect(read()).rejects.toThrow(unavailable);
    await expect(patch()).rejects.toThrow(unavailable);
    expect(host.write).not.toHaveBeenCalled();
    expect(JSON.stringify(host.error.mock.calls)).not.toContain("private-fixture");
    host.read.mockResolvedValue(JSON.stringify({ workspaceRoot: "legacy" }));
    await expect(read()).resolves.toMatchObject({ workspaceRoot: "legacy" });
  });

  it("并发重试只读取一次，凭据就绪前不发布或写入，恢复后保留原配置并刷新窗口", async () => {
    host.read.mockResolvedValueOnce("{").mockResolvedValue(JSON.stringify(saved));
    await initHarness();
    let release!: (value: string) => void;
    let notify!: () => void;
    const started = new Promise<void>((resolve) => { notify = resolve; });
    const pending = new Promise<string>((resolve) => { release = resolve; });
    host.credentials.read.mockImplementationOnce(() => { notify(); return pending; });
    const inFlight = Promise.all([read(), read()]);
    await started;
    expect(getHarnessSettings()).toEqual(toSettingsMirror(DEFAULT_SETTINGS));
    const writes = [patch(), key()];
    release("saved-fixture");
    await Promise.all(writes.map((write) => expect(write).rejects.toThrow(unavailable)));
    for (const result of await inFlight) {
      expect(result).toMatchObject({ workspaceRoot: "saved", profiles: [{ apiKey: "saved-fixture" }] });
    }
    expect(host.read).toHaveBeenCalledTimes(2);
    expect(host.write).not.toHaveBeenCalled();
    expect(host.credentials.write).not.toHaveBeenCalled();
    expect(host.broadcast).toHaveBeenCalledOnce();
    expect(host.theme).toHaveBeenLastCalledWith("light");
    expect(host.browser).toHaveBeenCalledWith(false);
    expect(host.tray).toHaveBeenCalledWith(true);
    expect(host.awake).toHaveBeenCalledWith(true);
    expect(host.send).toHaveBeenCalledExactlyOnceWith(IPC.pluginsChanged);
    await invoke(IPC.pluginsList);
    expect(host.inventory).toHaveBeenCalledWith({ workspaceRoot: "saved", userToggles: { notes: false } });
    await expect(patch()).resolves.toMatchObject({ workspaceRoot: "saved", uiFontSize: 16 });
    await expect(key()).resolves.toMatchObject({ profiles: [{ apiKey: "draft-fixture" }] });
    expect(host.write).toHaveBeenCalledTimes(2);
    expect(host.read).toHaveBeenCalledTimes(2);
  });

  it("并发重试共用失败结果，后续可重新发起，失败不会触发窗口刷新", async () => {
    host.read.mockResolvedValueOnce("{")
      .mockRejectedValueOnce(new Error("private-fixture"))
      .mockResolvedValue(JSON.stringify(saved));
    await initHarness();
    await Promise.all([read(), read()].map((attempt) => expect(attempt).rejects.toThrow(unavailable)));
    expect(host.read).toHaveBeenCalledTimes(2);
    expect(host.send).not.toHaveBeenCalled();
    await expect(key()).rejects.toThrow(unavailable);
    await expect(read()).resolves.toMatchObject({ workspaceRoot: "saved" });
    expect(host.read).toHaveBeenCalledTimes(3);
    expect(host.send).toHaveBeenCalledOnce();
    expect(JSON.stringify(host.error.mock.calls)).not.toContain("private-fixture");
  });

  it("窗口关闭导致的广播失败不能推翻已恢复的配置或泄漏错误", async () => {
    host.read.mockResolvedValueOnce("{").mockResolvedValue(JSON.stringify(saved));
    host.send.mockImplementationOnce(() => { throw new Error("private-fixture"); });
    await initHarness();
    await expect(read()).resolves.toMatchObject({ workspaceRoot: "saved" });
    expect(JSON.stringify(host.error.mock.calls)).not.toContain("private-fixture");
    await expect(patch()).resolves.toMatchObject({ workspaceRoot: "saved", uiFontSize: 16 });
  });

  it("新装时凭据目录不可用仍可完成引导、修改偏好和重启读取", async () => {
    host.read.mockRejectedValueOnce(missing());
    host.open.mockRejectedValue(new Error("private-fixture"));
    await initHarness();
    const chosen = { themeMode: "light", locale: "en-US", onboarded: true, terminalInheritProfile: false };
    await expect(invoke(IPC.settingsSet, { themeMode: "light", locale: "en-US", onboarded: true }))
      .resolves.toMatchObject({ themeMode: "light", locale: "en-US", onboarded: true });
    await expect(invoke(IPC.settingsSet, { terminalInheritProfile: false })).resolves.toMatchObject(chosen);
    const disk = host.write.mock.calls.at(-1)![1];
    expect(JSON.parse(disk)).toMatchObject(chosen);
    host.read.mockResolvedValue(disk);
    await initHarness();
    await expect(read()).resolves.toMatchObject(chosen);
    expect(host.open).not.toHaveBeenCalled();
    expect(host.error).not.toHaveBeenCalled();
  });

  it("已加载的密钥不随普通设置重新打开或写入，凭据故障也不会覆盖旧引用", async () => {
    host.read.mockResolvedValue(JSON.stringify(saved));
    await initHarness();
    host.open.mockClear().mockRejectedValue(new Error("private-fixture"));
    await expect(patch()).resolves.toMatchObject({ uiFontSize: 16, profiles: [{ apiKey: "saved-fixture" }] });
    const disk = host.write.mock.calls.at(-1)![1];
    expect(JSON.parse(disk)).toMatchObject({ profiles: [{ apiKeyRef: "keys/one", apiKey: "" }] });
    expect(disk).not.toContain("saved-fixture");
    expect(host.open).not.toHaveBeenCalled();
    await expect(invoke(IPC.settingsSet, { providerProfiles: { removeIds: ["one"] } }))
      .rejects.toThrow(/^Could not save settings$/);
    await expect(key()).rejects.toThrow(/^Could not save provider key$/);
    await expect(read()).resolves.toMatchObject({ uiFontSize: 16, profiles: [{ apiKeyRef: "keys/one" }] });
    expect(host.write).toHaveBeenCalledOnce();
    expect(host.credentials.delete).not.toHaveBeenCalled();
  });

  it("新增未填密钥的配置和修改插件开关不依赖凭据目录", async () => {
    host.read.mockResolvedValue(JSON.stringify({ profiles: [] }));
    host.open.mockRejectedValue(new Error("private-fixture"));
    await initHarness();
    await invoke(IPC.settingsSet, { providerProfiles: { updates: [
      { id: "one", create: { id: "one", enabled: true, apiKey: "", apiKeyRef: "keys/forged" } },
    ] } });
    await expect(invoke(IPC.settingsSet, { pluginToggleChanges: { notes: false } }))
      .resolves.toMatchObject({ pluginToggles: { notes: false } });
    const disk = host.write.mock.calls.at(-1)![1];
    expect(JSON.parse(disk).profiles).toMatchObject([{ id: "one", apiKey: "" }]);
    expect(disk).not.toContain("keys/forged");
    expect(host.open).not.toHaveBeenCalled();
  });

  it("凭据异常仅报告通用错误，不泄漏密钥或异常内容", async () => {
    host.read.mockResolvedValue(JSON.stringify(saved));
    host.credentials.read.mockRejectedValueOnce(new Error("private-fixture"));
    await initHarness();
    await expect(read()).resolves.toMatchObject({ workspaceRoot: "saved" });
    host.credentials.write.mockRejectedValueOnce(new Error("draft-fixture"));
    await expect(key()).rejects.toThrow(/^Could not save provider key$/);
    host.open.mockRejectedValueOnce(new Error("private-fixture"));
    await expect(invoke(IPC.settingsSet, { providerProfiles: { updates: [
      { id: "one", changes: { apiKey: "draft-fixture" } },
    ] } })).rejects.toThrow(/^Could not save settings$/);
    host.write.mockRejectedValueOnce(new Error("private-fixture"));
    await expect(patch()).rejects.toThrow(/^Could not save settings$/);
    expect(JSON.stringify(host.error.mock.calls)).not.toMatch(/private-fixture|draft-fixture/);
    expect(host.write).toHaveBeenCalledOnce();
    expect(host.write.mock.calls[0][1]).not.toContain("draft-fixture");
    await expect(read()).resolves.not.toMatchObject({ uiFontSize: 16 });
  });

  it("仅有凭据引用的设置临时不可读时，禁止空值覆盖并允许恢复", async () => {
    host.read.mockResolvedValue(JSON.stringify(saved));
    host.credentials.read.mockRejectedValue(Object.assign(new Error("private-fixture"), { code: "EBUSY" }));
    await initHarness();
    await expect(read()).rejects.toThrow(unavailable);
    await expect(patch()).rejects.toThrow(unavailable);
    await expect(key()).rejects.toThrow(unavailable);
    expect(host.write).not.toHaveBeenCalled();
    expect(host.credentials.delete).not.toHaveBeenCalled();
    expect(autoDownloadEnabled()).toBe(false);
    host.credentials.read.mockResolvedValue("saved-fixture");
    await expect(read()).resolves.toMatchObject({ profiles: [{ apiKey: "saved-fixture" }] });
    await expect(patch()).resolves.toMatchObject({ profiles: [{ apiKeyRef: "keys/one" }] });
    expect(JSON.stringify(host.error.mock.calls)).not.toMatch(/private-fixture|saved-fixture/);
  });

  it("迁移写入失败时只撤回新凭据，保留规范化后的设置，日志不包含原始异常", async () => {
    host.read.mockResolvedValueOnce("{").mockResolvedValue(JSON.stringify({
      ...saved, profiles: [{ id: "one", apiKey: "legacy-fixture" }],
    }));
    host.write.mockRejectedValueOnce(new Error("private-fixture"));
    await initHarness();
    await expect(read()).resolves.toMatchObject({ workspaceRoot: "saved", profiles: [{ apiKey: "legacy-fixture" }] });
    expect(getHarnessSettings().profiles[0]?.apiKeyRef).toBeUndefined();
    expect(host.credentials.delete).toHaveBeenCalledExactlyOnceWith("keys/new");
    expect(JSON.stringify(host.error.mock.calls)).not.toContain("private-fixture");
  });
});

it("已撤下的提问不能给迟到答复返回成功，不发送其他事件", async () => {
  const before = host.send.mock.calls.length;
  await expect(invoke(IPC.chatQuestionRespond, "expired", null)).rejects.toThrow("Question unavailable");
  expect(host.send.mock.calls).toHaveLength(before);
});
