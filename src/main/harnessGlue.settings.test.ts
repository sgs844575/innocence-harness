import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "@innocenceharness/harness-electron";
import { IPC } from "../shared/ipc";
import { getHarnessSettings, initHarness } from "./harnessGlue";
import { registerIpcHandlers } from "./ipc";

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
  default: { readFile: host.read, writeFile: host.write },
}));
vi.mock("@innocenceharness/secure-storage-node", () => ({ openSecureStorage: host.open }));
vi.mock("./credentialStore", () => ({ createCredentialStore: () => host.credentials }));
vi.mock("./appDataRoot", () => ({ appDataRoot: () => "fixture" }));
vi.mock("./appWindow", () => ({ getMainWindow: () => ({ isDestroyed: () => false, webContents: { send: host.send } }) }));
vi.mock("./theme", () => ({ setTheme: host.theme, broadcastTheme: host.broadcast }));
vi.mock("./tray", () => ({ applyCloseToTray: host.tray }));
vi.mock("./powerBlocker", () => ({ applyKeepAwake: host.awake }));
vi.mock("./browserSession", () => ({ applyBrowserEnabled: host.browser }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: host.error } }));
vi.mock("./pluginBoot", () => ({ createSessionComposition: () => ({ pluginInventory: host.inventory }) }));
vi.mock("./sessions", () => ({
  runtimeTranscriptFileFor: vi.fn(), sessionSubagentHistoryFile: vi.fn(), listMessages: vi.fn(() => []),
  getSession: vi.fn(), listSessions: vi.fn(() => []), getContextUsage: vi.fn(), updateContextUsage: vi.fn(),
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
  host.credentials.read.mockResolvedValue("saved-fixture");
  host.credentials.write.mockResolvedValue("keys/new");
});

describe("宿主设置恢复", () => {
  it("首次运行缺少文件时使用默认设置，之后可正常创建文件", async () => {
    host.read.mockRejectedValue(missing());
    await initHarness();
    await expect(read()).resolves.toEqual(DEFAULT_SETTINGS);
    await expect(patch()).resolves.toMatchObject({ uiFontSize: 16 });
    expect(host.read).toHaveBeenCalledOnce();
    expect(host.write).toHaveBeenCalledOnce();
  });

  it.each([
    "{", "null", "[]", "false", '{"profiles":{}}', '{"profiles":[{"name":"missing-id"}]}',
    '{"profiles":[{"id":"  "}]}', '{"profiles":[{"id":"one","name":"A"},{"id":"one","name":"B"}]}',
  ])(
    "文件损坏时拒绝展示默认值和覆盖文件，坏输入 %s", async (raw) => {
      host.read.mockResolvedValue(raw);
      await initHarness();
      expect(getHarnessSettings()).toEqual(DEFAULT_SETTINGS);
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
    expect(getHarnessSettings()).toEqual(DEFAULT_SETTINGS);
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

  it("凭据异常仅报告通用错误，不泄漏密钥或异常内容", async () => {
    host.read.mockResolvedValue(JSON.stringify(saved));
    host.credentials.read.mockRejectedValueOnce(new Error("private-fixture"));
    await initHarness();
    await expect(read()).resolves.toMatchObject({ workspaceRoot: "saved" });
    host.credentials.write.mockRejectedValueOnce(new Error("draft-fixture"));
    await expect(key()).rejects.toThrow(/^Could not save provider key$/);
    host.open.mockRejectedValueOnce(new Error("private-fixture"));
    await expect(patch()).rejects.toThrow(/^Could not save settings$/);
    expect(JSON.stringify(host.error.mock.calls)).not.toMatch(/private-fixture|draft-fixture/);
    expect(host.write).not.toHaveBeenCalled();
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
