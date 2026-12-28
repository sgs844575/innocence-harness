import { describe, expect, it, vi } from "vitest";
import type { AutomationCandidate, AutomationDefinition, AutomationService } from "@innocenceharness/harness-automation";
import { createAutomationLifecycle } from "./automationLifecycle";

const candidate: AutomationCandidate = {
  trigger: { kind: "schedule", expression: "every second", everyMs: 1_000 },
  actions: [{ kind: "review", command: "Review pending tasks" }],
  constraints: ["ask permission"],
  reviewSummary: "Review pending tasks on schedule.",
};

const definition = (overrides: Partial<AutomationDefinition> = {}): AutomationDefinition => ({
  id: "automation-1",
  name: "Scheduled review",
  candidate,
  targetSessionId: "session-1",
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

it("关闭时同时结束手动和调度请求，并等待两者释放", async () => {
  const controlledService = service([]);
  let settle!: () => void;
  const pending = new Promise<void>((resolve) => { settle = resolve; });
  const manual = vi.fn(() => pending);
  const lifecycle = createAutomationLifecycle({ controlledService: { ...controlledService, cancelPending: manual }, isIdle: () => false });
  const closed = vi.fn();
  const shutdown = lifecycle.dispose().then(closed);
  await Promise.resolve();
  expect(manual).toHaveBeenCalledOnce();
  expect(closed).not.toHaveBeenCalled();
  settle();
  await shutdown;
  expect(closed).toHaveBeenCalledOnce();
});

function service(definitions: AutomationDefinition[]): AutomationService {
  return {
    generateCandidate: vi.fn(),
    confirmCandidate: vi.fn(async (_candidate, name, targetSessionId) => {
      const next = definition({ name, targetSessionId, updatedAt: 2 });
      definitions.push(next);
      return next;
    }),
    updateDefinition: vi.fn(async (id, _candidate, name, targetSessionId, enabled) => {
      const index = definitions.findIndex((item) => item.id === id);
      if (index < 0) throw new Error("automation not found");
      const next = definition({ id, name, targetSessionId, enabled, updatedAt: 3 });
      definitions[index] = next;
      return next;
    }),
    setEnabled: vi.fn(async (id, enabled) => {
      const index = definitions.findIndex((item) => item.id === id);
      if (index < 0) throw new Error("automation not found");
      const next = { ...definitions[index]!, enabled };
      definitions[index] = next;
      return next;
    }),
    deleteDefinition: vi.fn((id) => {
      const index = definitions.findIndex((item) => item.id === id);
      if (index < 0) return false;
      definitions.splice(index, 1);
      return true;
    }),
    list: vi.fn(() => [...definitions]),
    trigger: vi.fn(async () => {}),
  } as AutomationService;
}

describe("automation lifecycle", () => {
  it("restores confirmed durable definitions at startup and dispatches due schedules", async () => {
    vi.useFakeTimers();
    try {
      const definitions = [definition()];
      const controlledService = service(definitions);
      const lifecycle = createAutomationLifecycle({ controlledService, isIdle: () => false });

      lifecycle.start();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(controlledService.trigger).toHaveBeenCalledWith("automation-1", expect.objectContaining({
        trigger: "schedule",
        sessionId: "session-1",
        signal: expect.any(AbortSignal),
      }));
      await lifecycle.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resynchronizes the dispatcher after confirmation and update", async () => {
    const definitions: AutomationDefinition[] = [];
    const controlledService = service(definitions);
    const lifecycle = createAutomationLifecycle({ controlledService, isIdle: () => false });

    await lifecycle.confirm(candidate, "First", "session-1");
    await lifecycle.update("automation-1", candidate, "Updated", "session-1", false);

    expect(controlledService.list).toHaveBeenCalledTimes(2);
    expect(controlledService.updateDefinition).toHaveBeenCalledWith("automation-1", candidate, "Updated", "session-1", false);
    await lifecycle.dispose();
  });

  it("仅在开关写入成功后同步调度，旧表达式任务不注册定时器", async () => {
    vi.useFakeTimers();
    const controlledService = service([
      definition(),
      definition({ id: "legacy", candidate: { ...candidate, trigger: { kind: "schedule", expression: "daily" } } }),
    ]);
    const lifecycle = createAutomationLifecycle({ controlledService, isIdle: () => false });
    try {
      lifecycle.start();
      expect(vi.getTimerCount()).toBe(1);
      vi.mocked(controlledService.setEnabled).mockRejectedValueOnce(new Error("write failed"));
      await expect(lifecycle.setEnabled("automation-1", false)).rejects.toThrow("write failed");
      expect(vi.getTimerCount()).toBe(1);
      await lifecycle.setEnabled("automation-1", false);
      expect(vi.getTimerCount()).toBe(0);
      await lifecycle.setEnabled("legacy", false);
      await lifecycle.setEnabled("legacy", true);
      expect(vi.getTimerCount()).toBe(0);
      await lifecycle.setEnabled("automation-1", true);
      expect(vi.getTimerCount()).toBe(1);
      expect(controlledService.updateDefinition).not.toHaveBeenCalled();
    } finally {
      await lifecycle.dispose();
      vi.useRealTimers();
    }
  });

  it("removes a definition from durable state and aborts its active automatic dispatch", async () => {
    vi.useFakeTimers();
    try {
      const definitions = [definition()];
      let activeSignal: AbortSignal | undefined;
      const controlledService = service(definitions);
      controlledService.trigger = vi.fn((_id, input) => new Promise<void>((resolve) => {
        activeSignal = input.signal;
        input.signal.addEventListener("abort", () => resolve(), { once: true });
      }));
      const lifecycle = createAutomationLifecycle({ controlledService, isIdle: () => false });

      lifecycle.start();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(activeSignal?.aborted).toBe(false);
      expect(lifecycle.delete("automation-1")).toBe(true);
      expect(activeSignal?.aborted).toBe(true);
      await lifecycle.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("awaits dispatcher disposal through its owner", async () => {
    const controlledService = service([]);
    const dispose = vi.fn(async () => {});
    const lifecycle = createAutomationLifecycle({
      controlledService,
      isIdle: () => false,
      dispatcher: { start: vi.fn(), sync: vi.fn(), remove: vi.fn(), dispose },
    });

    await lifecycle.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });
});
