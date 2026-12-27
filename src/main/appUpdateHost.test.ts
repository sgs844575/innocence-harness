import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAppUpdates } from "./appUpdateHost";
import { appUpdateChannels as channels, type AppUpdateState } from "../shared/appUpdateIpc";

const host = vi.hoisted(() => ({
  installed: true, quit: vi.fn(), release: vi.fn(), restart: vi.fn(),
  request: vi.fn(), feed: vi.fn(), download: vi.fn(), send: vi.fn(),
  handlers: new Map<string, (event: unknown) => AppUpdateState>(),
}));

// 内置的异步延时不走全局时钟。测试将同一延时接到可推进的时钟。
vi.mock("node:timers/promises", () => ({
  setTimeout: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
}));
vi.mock("./appUpdateFeed", async (source) => ({
  ...await source<typeof import("./appUpdateFeed")>(),
  isUpdateInstall: () => host.installed,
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
  host.request.mockImplementation(async () => new Response("f".repeat(40) + " InnocenceHarness-0.2.0-full.nupkg 4000"));
  running = false;
});
afterEach(() => {
  updates?.stop();
  vi.useRealTimers();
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
