import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppUpdateService } from "./appUpdateService";

function fixture(overrides: Partial<Parameters<typeof createAppUpdateService>[0]> = {}) {
  const deps = {
    supported: true,
    autoDownload: () => false,
    isBusy: () => false,
    latest: vi.fn(async (_signal: AbortSignal) => "0.2.0"),
    download: vi.fn(async (_version: string) => true),
    change: vi.fn(),
    quit: vi.fn(),
    ...overrides,
  };
  const service = createAppUpdateService(deps);
  return { ...deps, service };
}
const flush = () => vi.advanceTimersByTimeAsync(0);
beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("应用更新", () => {
  it("未安装时拒绝所有动作并且不启动后台检查", async () => {
    const { service, latest, download, quit } = fixture({ supported: false, autoDownload: () => true });
    expect(service.check().phase).toBe("unsupported");
    service.download();
    service.install();
    await vi.advanceTimersByTimeAsync(86400000);
    expect(latest).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(quit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("关闭自动下载后手动分步操作，检查和下载去重，重启前重新检查任务", async () => {
    let busy = false;
    const { service, latest, download, quit, change } = fixture({ isBusy: () => busy });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(latest).not.toHaveBeenCalled();
    service.install();
    service.download();
    expect(service.check().phase).toBe("checking");
    service.check();
    await flush();
    expect(latest).toHaveBeenCalledOnce();
    expect(service.state()).toEqual({ phase: "available", version: "0.2.0" });
    expect(download).not.toHaveBeenCalled();
    expect(service.download().phase).toBe("downloading");
    service.download();
    service.check();
    service.install();
    await flush();
    expect(download).toHaveBeenCalledOnce();
    expect(download).toHaveBeenCalledWith("0.2.0");
    expect(service.state()).toEqual({ phase: "ready", version: "0.2.0", busy: false });
    busy = true;
    expect(service.install()).toEqual({ phase: "ready", version: "0.2.0", busy: true });
    expect(quit).not.toHaveBeenCalled();
    busy = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(change).toHaveBeenLastCalledWith({ phase: "ready", version: "0.2.0", busy: false });
    expect(service.install().phase).toBe("restarting");
    service.install();
    expect(quit).toHaveBeenCalledOnce();
    service.stop();
    expect(service.restartRequested()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("启动延后检查，读取最新偏好，下载后等待用户确认", async () => {
    let auto = true;
    const { service, latest, download, quit } = fixture({ autoDownload: () => auto });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(latest).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(45_000);
    expect(latest).toHaveBeenCalledOnce();
    expect(download).toHaveBeenCalledOnce();
    expect(service.state().phase).toBe("ready");
    auto = false;
    await vi.advanceTimersByTimeAsync(24 * 3600_000);
    expect(quit).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledOnce();
    service.stop();
    expect(service.restartRequested()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("清单返回前关闭自动下载就不下载，重新开启后定时巡检生效", async () => {
    let auto = true;
    const { service, download } = fixture({ autoDownload: () => auto });
    service.check();
    auto = false;
    await flush();
    expect(service.state().phase).toBe("available");
    expect(download).not.toHaveBeenCalled();
    auto = true;
    await vi.advanceTimersByTimeAsync(7 * 3600_000);
    expect(service.state().phase).toBe("ready");
    expect(download).toHaveBeenCalledOnce();
    service.stop();
  });

  it("检查与下载错误支持安全重试，过期结果不允许重启", async () => {
    const latest = vi.fn().mockRejectedValueOnce(new Error("private")).mockResolvedValue("0.2.0");
    const download = vi.fn().mockRejectedValueOnce(new Error("private")).mockResolvedValue(false);
    const { service, quit } = fixture({ latest, download, autoDownload: () => true });
    service.check();
    await flush();
    expect(service.state()).toEqual({ phase: "failed", action: "check" });
    service.check();
    await flush();
    expect(service.state()).toEqual({ phase: "failed", action: "download" });
    service.check();
    await flush();
    expect(service.state().phase).toBe("current");
    latest.mockResolvedValueOnce(undefined);
    service.check();
    await flush();
    expect(service.state().phase).toBe("current");
    service.install();
    expect(quit).not.toHaveBeenCalled();
    service.stop();
  });

  it("关机立即取消清单读取并忽略晚到的结果", async () => {
    const latest = vi.fn(async (_signal: AbortSignal) => "1.2.3");
    const { service, change, download } = fixture({ latest, autoDownload: () => true });
    service.check();
    service.stop();
    service.stop();
    await flush();
    expect(latest.mock.calls[0]![0].aborted).toBe(true);
    expect(change).toHaveBeenCalledTimes(1);
    expect(download).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
