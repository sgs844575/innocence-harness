import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { disposeAutomationLifecycle, listAutomations, setAutomationEnabled, startAutomationLifecycle } from "./harnessGlue";

const host = vi.hoisted(() => ({ root: "", on: vi.fn(), off: vi.fn() }));
vi.mock("./appDataRoot", () => ({ appDataRoot: () => host.root }));
vi.mock("./appWindow", () => ({ getMainWindow: () => undefined }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("electron", () => ({
  app: { isPackaged: false, getLocale: () => "en-US", getName: () => "InnocenceHarness" },
  dialog: {}, shell: {}, Notification: { isSupported: () => false },
  powerMonitor: { getSystemIdleTime: () => 0, on: host.on, removeListener: host.off },
}));

it("旧任务启停只改状态，目标失效仍能停用，保存失败后可重试", async () => {
  host.root = mkdtempSync(path.join(tmpdir(), "automation-toggle-"));
  const file = path.join(host.root, "automations.json");
  const legacy = {
    id: "legacy", name: "Review", createdAt: 1, updatedAt: 1, enabled: true,
    candidate: {
      trigger: { kind: "idle", expression: "5m" },
      actions: [{ kind: "review", command: "Review recent changes" }],
      constraints: [], reviewSummary: "Review pending work.",
    },
  };
  const missing = { ...legacy, id: "missing", targetSessionId: "deleted" };
  writeFileSync(file, JSON.stringify({ version: 1, definitions: [legacy, missing] }), "utf8");
  vi.resetModules();
  const glue = await import("./harnessGlue");
  try {
    const saved = await glue.setAutomationEnabled("legacy", false);
    expect(saved).toEqual({ ...legacy, enabled: false, updatedAt: expect.any(Number) });
    expect(JSON.parse(readFileSync(file, "utf8")).definitions).toEqual([saved, missing]);
    await glue.setAutomationEnabled("missing", false);
    await expect(glue.setAutomationEnabled(" missing ", true)).rejects.toThrow("automation session not found");
    const backup = file + ".bak";
    renameSync(file, backup);
    mkdirSync(file);
    await expect(glue.setAutomationEnabled("legacy", true)).rejects.toThrow();
    expect(glue.listAutomations().map((item) => item.enabled)).toEqual([false, false]);
    rmdirSync(file);
    renameSync(backup, file);
    await glue.setAutomationEnabled("legacy", true);
    const { createAutomationStore } = await import("./automationStore");
    const reopened = createAutomationStore(file).list();
    expect(reopened[0]).toEqual({ ...legacy, updatedAt: expect.any(Number) });
    expect(reopened[1]?.enabled).toBe(false);
  } finally {
    await glue.disposeAutomationLifecycle();
    rmSync(host.root, { recursive: true, force: true });
  }
});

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
    await expect(setAutomationEnabled("daily", false)).rejects.toThrow("disposed");
    expect(listAutomations()[0]?.enabled).toBe(true);
    expect(listAutomations()).toHaveLength(1);
    expect(host.on).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await disposeAutomationLifecycle();
    vi.useRealTimers();
    rmSync(host.root, { recursive: true, force: true });
  }
});
