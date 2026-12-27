import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { disposeAutomationLifecycle, listAutomations, startAutomationLifecycle } from "./harnessGlue";

const host = vi.hoisted(() => ({ root: "", on: vi.fn(), off: vi.fn() }));
vi.mock("./appDataRoot", () => ({ appDataRoot: () => host.root }));
vi.mock("./appWindow", () => ({ getMainWindow: () => undefined }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("electron", () => ({
  app: { isPackaged: false, getLocale: () => "en-US", getName: () => "InnocenceHarness" },
  dialog: {}, shell: {}, Notification: { isSupported: () => false },
  powerMonitor: { getSystemIdleTime: () => 0, on: host.on, removeListener: host.off },
}));

it("启动读取失败后，列表重试恢复调度且不重复注册，退出后不能重启", async () => {
  host.root = mkdtempSync(path.join(tmpdir(), "automation-recovery-"));
  const file = path.join(host.root, "automations.json");
  vi.useFakeTimers();
  try {
    writeFileSync(file, "{", "utf8");
    expect(startAutomationLifecycle).toThrow();
    expect(listAutomations).toThrow();
    expect(host.on).not.toHaveBeenCalled();
    writeFileSync(file, JSON.stringify({ version: 1, definitions: [{
      id: "daily", name: "Daily", enabled: true, createdAt: 1, updatedAt: 1, targetSessionId: "one",
      candidate: {
        trigger: { kind: "schedule", expression: "every hour", everyMs: 3_600_000 },
        actions: [{ kind: "review", command: "Review changes" }],
        constraints: ["ask permission"], reviewSummary: "Review changes.",
      },
    }] }), "utf8");
    expect(listAutomations()).toHaveLength(1);
    expect(listAutomations()).toHaveLength(1);
    expect(host.on).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    await disposeAutomationLifecycle();
    expect(host.off).toHaveBeenCalledOnce();
    expect(listAutomations()).toHaveLength(1);
    expect(host.on).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await disposeAutomationLifecycle();
    vi.useRealTimers();
    rmSync(host.root, { recursive: true, force: true });
  }
});
