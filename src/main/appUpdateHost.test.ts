import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { NsisUpdater as InstallerUpdater, UpdateCheckResult, UpdateInfo } from "electron-updater";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { registerAppUpdates } from "./appUpdateHost";
import { releaseFeed } from "./appUpdateFeed";
import { appUpdateChannels as channels, type AppUpdateState } from "../shared/appUpdateIpc";

const host = vi.hoisted(() => ({
  installed: true, quit: vi.fn(), release: vi.fn(), restart: vi.fn(),
  wizard: false, makeClient: vi.fn(),
  request: vi.fn(), feed: vi.fn(), download: vi.fn(), send: vi.fn(),
  handlers: new Map<string, (event: unknown) => AppUpdateState>(),
}));

// 内置的异步延时不走全局时钟。测试将同一延时接到可推进的时钟。
vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}));
vi.mock("./appUpdateFeed", async (source) => ({
  ...await source<typeof import("./appUpdateFeed")>(),
  installedUpdateKind: () => host.installed ? host.wizard ? "wizard" : "legacy" : undefined,
}));
vi.mock("electron-updater", () => ({
  NsisUpdater: class {
    constructor() { return host.makeClient(); }
  },
}));
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    app: Object.assign(new EventEmitter(), { isPackaged: true, getVersion: () => "0.1.1", quit: host.quit, releaseSingleInstanceLock: host.release }),
    net: { fetch: host.request },
    autoUpdater: Object.assign(new EventEmitter(), {
      setFeedURL: host.feed, checkForUpdates: host.download, quitAndInstall: host.restart,
    }),
    ipcMain: {
      handle: (channel: string, handler: (event: unknown) => AppUpdateState) => host.handlers.set(channel, handler),
      removeHandler: (channel: string) => host.handlers.delete(channel),
    },
  };
});
import { app, autoUpdater, type WebContents } from "electron";

const webContents = { mainFrame: {}, send: host.send, isDestroyed: () => false } as unknown as WebContents;
const sender = { sender: webContents, senderFrame: webContents.mainFrame };
const get = (channel: string) => host.handlers.get(channel)!(sender);
const flush = () => vi.advanceTimersByTimeAsync(0);
let running = false;
let updates: ReturnType<typeof registerAppUpdates>;
function start(firstRun = false) {
  updates = registerAppUpdates({
    getOwner: () => webContents, controlled: false, firstRun,
    autoDownload: () => false, isBusy: () => running,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  host.installed = true;
  host.wizard = false;
  host.send.mockReset();
  host.request.mockImplementation(async () => new Response("f".repeat(40) + " InnocenceHarness-0.2.0-full.nupkg 4000"));
  running = false;
});
afterEach(() => {
  updates?.stop();
  vi.useRealTimers();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { resolve, promise };
}

async function wizardFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "update-wizard-"));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, "InnocenceHarness-0.2.0-win-x64.exe");
  const bytes = Buffer.from("installer fixture");
  await fs.writeFile(file, bytes);
  const sha512 = createHash("sha512").update(bytes).digest("base64");
  const info: UpdateInfo = {
    version: "0.2.0", releaseDate: "2026-01-01", path: path.basename(file), sha512,
    files: [{ url: path.basename(file), sha512, size: bytes.length }],
  };
  const { CancellationToken } = await vi.importActual<typeof import("electron-updater")>("electron-updater");
  const token = new CancellationToken();
  const check: UpdateCheckResult = {
    isUpdateAvailable: true, versionInfo: info, updateInfo: info, cancellationToken: token, downloadPromise: null,
  };
  const client = {
    autoDownload: true, autoInstallOnAppQuit: true, allowPrerelease: true, allowDowngrade: true,
    disableWebInstaller: false, disableDifferentialDownload: true, previousBlockmapBaseUrlOverride: null,
    logger: console, installDirectory: undefined,
    setFeedURL: vi.fn<InstallerUpdater["setFeedURL"]>(),
    checkForUpdates: vi.fn<InstallerUpdater["checkForUpdates"]>().mockResolvedValue(check),
    downloadUpdate: vi.fn<InstallerUpdater["downloadUpdate"]>().mockResolvedValue([file]),
    quitAndInstall: vi.fn<InstallerUpdater["quitAndInstall"]>(),
  } satisfies Pick<InstallerUpdater,
    "autoDownload" | "autoInstallOnAppQuit" | "allowPrerelease" | "allowDowngrade" | "disableWebInstaller" |
    "disableDifferentialDownload" | "previousBlockmapBaseUrlOverride" | "logger" | "installDirectory" | "setFeedURL" |
    "checkForUpdates" | "downloadUpdate" | "quitAndInstall">;
  host.wizard = true;
  host.makeClient.mockReturnValue(client);
  start();
  expect(get(channels.check).phase).toBe("checking");
  await flush();
  expect(get(channels.get)).toEqual({ phase: "available", version: "0.2.0" });
  expect(host.makeClient).not.toHaveBeenCalled();
  const download = () => {
    const settled = new Promise<AppUpdateState>((resolve) => {
      host.send.mockImplementation((_channel: string, state: AppUpdateState) => {
        if (state.phase !== "downloading") resolve(state);
      });
    });
    expect(get(channels.download).phase).toBe("downloading");
    expect(host.download).not.toHaveBeenCalled();
    return settled;
  };
  return { file, bytes, info, check, client, token, download };
}

describe("分步安装向导的更新", () => {
  it.each(["normal", "unwritable", "corrupt"])("只把已核验的安装文件留作下一次差分的基础 %s", async (mode) => {
    const { file, bytes, client, download } = await wizardFixture();
    const local = path.dirname(file);
    vi.stubEnv("LOCALAPPDATA", local);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const cache = path.join(local, "innocenceharness-updater");
    const base = path.join(cache, "installer.exe");
    const next = path.join(cache, "pending", path.basename(file));
    await fs.mkdir(path.dirname(next), { recursive: true });
    if (mode === "unwritable") await fs.mkdir(base);
    else await fs.writeFile(base, "old");
    await fs.writeFile(next, mode === "corrupt" ? Buffer.alloc(bytes.length) : bytes);
    client.downloadUpdate.mockResolvedValue([next]);
    const state = await download();
    expect(state.phase).toBe(mode === "corrupt" ? "failed" : "ready");
    if (mode === "unwritable") expect((await fs.stat(base)).isDirectory()).toBe(true);
    else expect(await fs.readFile(base)).toEqual(mode === "corrupt" ? Buffer.from("old") : bytes);
    expect((await fs.readdir(cache)).sort()).toEqual(["installer.exe", "pending"]);
  });

  it("仅在下载时实例化，按已发现版本固定源并通过现有忙碌与关机门禁", async () => {
    const { client, token, download } = await wizardFixture();
    running = true;
    const ready = download();
    get(channels.download);
    await expect(ready).resolves.toEqual({ phase: "ready", version: "0.2.0", busy: true });
    expect(host.makeClient).toHaveBeenCalledOnce();
    expect(client).toMatchObject({
      autoDownload: false, autoInstallOnAppQuit: false, allowPrerelease: false, allowDowngrade: false,
      disableWebInstaller: true, disableDifferentialDownload: false,
      installDirectory: path.dirname(process.execPath),
      previousBlockmapBaseUrlOverride: releaseFeed("0.1.1"),
    });
    expect(client.setFeedURL).toHaveBeenCalledExactlyOnceWith({
      provider: "generic", url: releaseFeed("0.2.0"), useMultipleRangeRequest: false,
    });
    expect(client.setFeedURL).toHaveBeenCalledBefore(client.checkForUpdates);
    expect(client.downloadUpdate).toHaveBeenCalledExactlyOnceWith(token);
    get(channels.install);
    expect(host.quit).not.toHaveBeenCalled();
    running = false;
    get(channels.install);
    expect(host.quit).toHaveBeenCalledOnce();
    expect(updates.restartAfterShutdown()).toBe(false);
    updates.stop();
    expect(updates.restartAfterShutdown()).toBe(true);
    expect(host.release).toHaveBeenCalledBefore(client.quitAndInstall);
    expect(client.quitAndInstall).toHaveBeenCalledExactlyOnceWith(true, true);
    expect(updates.restartAfterShutdown()).toBe(false);
    expect(host.restart).not.toHaveBeenCalled();
  });

  it.each(["version", "url", "missing", "empty", "multiple", "size", "digest"])(
    "拒绝不匹配或损坏的安装包 %s，不能请求重启", async (issue) => {
      const { client, check, info, file, bytes, download } = await wizardFixture();
      if (issue === "version") client.checkForUpdates.mockResolvedValue({ ...check, updateInfo: { ...info, version: "1.0.0" } });
      if (issue === "url") info.files[0]!.url = "https://unknown.invalid/file.exe";
      if (issue === "missing") client.checkForUpdates.mockResolvedValue(null);
      if (issue === "empty") client.downloadUpdate.mockResolvedValue([]);
      if (issue === "multiple") client.downloadUpdate.mockResolvedValue([file, file]);
      if (issue === "size") await fs.truncate(file, 2);
      if (issue === "digest") await fs.writeFile(file, Buffer.alloc(bytes.length));
      await expect(download()).resolves.toEqual({ phase: "failed", action: "download" });
      if (["version", "url", "missing"].includes(issue)) expect(client.downloadUpdate).not.toHaveBeenCalled();
      get(channels.install);
      expect(host.quit).not.toHaveBeenCalled();
      updates.stop();
      expect(updates.restartAfterShutdown()).toBe(false);
      expect(client.quitAndInstall).not.toHaveBeenCalled();
    },
  );

  it.each(["check", "download"])("关机时取消 %s，不允许晚到的成功结果启动安装", async (phase) => {
    const { client, check, file, token, download } = await wizardFixture();
    const started = deferred();
    const release = deferred();
    if (phase === "check") client.checkForUpdates.mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return check;
    });
    else client.downloadUpdate.mockImplementation(async () => {
      started.resolve();
      await release.promise;
      return [file];
    });
    void download();
    await started.promise;
    updates.stop();
    const calls = host.send.mock.calls.length;
    if (phase === "download") expect(token.cancelled).toBe(true);
    release.resolve();
    await flush();
    if (phase === "check") expect(client.downloadUpdate).not.toHaveBeenCalled();
    expect(token.cancelled).toBe(true);
    expect(host.send.mock.calls).toHaveLength(calls);
    expect(updates.restartAfterShutdown()).toBe(false);
    expect(client.quitAndInstall).not.toHaveBeenCalled();
  });

  it("检查已无新版本或下载失败后可重新检查并下载，正常退出不安装", async () => {
    const { client, check, download } = await wizardFixture();
    client.checkForUpdates.mockResolvedValueOnce({ ...check, isUpdateAvailable: false, cancellationToken: undefined });
    await expect(download()).resolves.toEqual({ phase: "current" });
    expect(client.downloadUpdate).not.toHaveBeenCalled();
    get(channels.check);
    await flush();
    client.downloadUpdate.mockRejectedValueOnce(new Error("private"));
    await expect(download()).resolves.toEqual({ phase: "failed", action: "download" });
    get(channels.check);
    await flush();
    await expect(download()).resolves.toMatchObject({ phase: "ready" });
    updates.stop();
    expect(updates.restartAfterShutdown()).toBe(false);
    expect(client.quitAndInstall).not.toHaveBeenCalled();
    expect(host.release).not.toHaveBeenCalled();
  });

  it("取消回调异常不阻断关机清理", async () => {
    const { client, file, token, download } = await wizardFixture();
    const started = deferred();
    const release = deferred();
    client.downloadUpdate.mockImplementation(async () => {
      token.once("cancel", () => { throw new Error("closed"); });
      started.resolve();
      await release.promise;
      return [file];
    });
    void download();
    await started.promise;
    try {
      expect(() => updates.stop()).not.toThrow();
      expect(host.handlers.size).toBe(0);
    } finally {
      release.resolve();
      await flush();
    }
    expect(updates.restartAfterShutdown()).toBe(false);
    expect(client.quitAndInstall).not.toHaveBeenCalled();
  });

  it("确认后到交接前出现新任务时不再启动安装", async () => {
    const { client, download } = await wizardFixture();
    await expect(download()).resolves.toMatchObject({ phase: "ready" });
    get(channels.install);
    updates.stop();
    running = true;
    expect(updates.restartAfterShutdown()).toBe(false);
    expect(client.quitAndInstall).not.toHaveBeenCalled();
    expect(host.release).not.toHaveBeenCalled();
  });

  it("确认重启后文件缺失也不启动安装程序", async () => {
    const { client, file, download } = await wizardFixture();
    await expect(download()).resolves.toMatchObject({ phase: "ready" });
    get(channels.install);
    updates.stop();
    await fs.unlink(file);
    expect(updates.restartAfterShutdown()).toBe(false);
    expect(client.quitAndInstall).not.toHaveBeenCalled();
  });
});

describe("更新宿主", () => {
  it("只接受主窗口与主框架操作，未安装时不访问网络", () => {
    host.installed = false;
    start();
    const check = host.handlers.get(channels.check)!;
    expect(() => check({ ...sender, senderFrame: {} })).toThrow();
    expect(() => check({ sender: { mainFrame: webContents.mainFrame }, senderFrame: webContents.mainFrame })).toThrow();
    expect(get(channels.check)).toEqual({ phase: "unsupported" });
    expect(host.request).not.toHaveBeenCalled();
    expect(host.download).not.toHaveBeenCalled();
    updates.stop();
    expect(host.handlers.size).toBe(0);
    expect(updates.restartAfterShutdown()).toBe(false);
  });

  it("首次启动避开安装锁，固定版本下载，确认并完成清理后才让新进程接管", async () => {
    start(true);
    expect(get(channels.check).phase).toBe("checking");
    await flush();
    expect(host.request).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(get(channels.get)).toEqual({ phase: "available", version: "0.2.0" });
    expect(host.download).not.toHaveBeenCalled();
    get(channels.download);
    get(channels.download);
    expect(host.feed).toHaveBeenCalledWith({ url: expect.stringMatching(/\/releases\/download\/v0\.2\.0\/$/) });
    expect(host.download).toHaveBeenCalledOnce();
    running = true;
    autoUpdater.emit("update-downloaded", {}, "", "0.2.0");
    await flush();
    expect(host.send).toHaveBeenLastCalledWith(channels.changed, { phase: "ready", version: "0.2.0", busy: true });
    get(channels.install);
    expect(host.quit).not.toHaveBeenCalled();
    running = false;
    get(channels.install);
    expect(host.quit).toHaveBeenCalledOnce();
    expect(host.restart).not.toHaveBeenCalled();
    expect(updates.restartAfterShutdown()).toBe(false);
    updates.stop();
    expect(updates.restartAfterShutdown()).toBe(true);
    expect(host.release).toHaveBeenCalledBefore(host.restart);
    expect(updates.restartAfterShutdown()).toBe(false);
    expect(host.restart).toHaveBeenCalledOnce();
    expect(host.handlers.size).toBe(0);
    expect(autoUpdater.eventNames()).toEqual([]);
  });

  it("下载失败和版本不符不会触发重启，重试可恢复，不残留事件监听", async () => {
    start();
    for (const event of ["error", "update-downloaded", "update-not-available"]) {
      get(channels.check);
      await flush();
      expect(get(channels.download).phase).toBe("downloading");
      autoUpdater.emit(event, new Error("private"), "", "9.9.9");
      await flush();
      expect(get(channels.get)).toEqual(event === "update-not-available"
        ? { phase: "current" } : { phase: "failed", action: "download" });
      expect(autoUpdater.eventNames()).toEqual([]);
      get(channels.install);
    }
    expect(host.quit).not.toHaveBeenCalled();
    expect(host.restart).not.toHaveBeenCalled();
  });

  it.each(["error", "update-downloaded", "quit"])("退出期间安全处理迟到的原生事件 %s，不重启、不推送、不残留监听", async (event) => {
    start();
    get(channels.check);
    await flush();
    get(channels.download);
    updates.stop();
    const before = host.send.mock.calls.length;
    if (event === "quit") app.emit("quit", {}, 0);
    else if (event === "error") autoUpdater.emit("error", new Error("private"));
    else autoUpdater.emit("update-downloaded", {}, "", "0.2.0");
    await flush();
    expect(host.send.mock.calls).toHaveLength(before);
    expect(host.handlers.size).toBe(0);
    expect(autoUpdater.eventNames()).toEqual([]);
    expect(app.listenerCount("quit")).toBe(0);
    expect(updates.restartAfterShutdown()).toBe(false);
    expect(host.restart).not.toHaveBeenCalled();
  });
});
