import { describe, expect, it, vi } from "vitest";
import {
  createAutomationDispatcher,
  createAutomationService,
  parseStoredCandidate,
  type AutomationDefinition,
  type StoredAutomationCandidate,
} from "../src";

const scheduled = { kind: "schedule", expression: "Every minute", everyMs: 60_000 } as const;
const idle = { kind: "idle", expression: "After inactivity", idleForMs: 30_000 } as const;
const manual = { kind: "manual", expression: "On request" } as const;
const candidate = {
  trigger: scheduled,
  actions: [{ kind: "review" as const, command: "Review changes" }],
  constraints: ["Read only"],
  reviewSummary: "Review pending changes",
};
const run = { trigger: "manual", sessionId: "s", routeId: "main" } as const;

function fixture(stored: StoredAutomationCandidate, targetSessionId?: string) {
  const original = {
    id: "job", name: "Check changes", candidate: stored, targetSessionId,
    createdAt: 1, updatedAt: 2, enabled: true,
    loop: { loopFile: "checks.md", pacing: { minMs: 400 } },
    extra: "preserve",
  };
  let current: AutomationDefinition = original;
  const save = vi.fn((next: AutomationDefinition) => { current = next; });
  const dispatch = vi.fn(async () => {});
  const service = createAutomationService({
    candidateModel: { value: {}, providerId: "p", modelId: "m" },
    candidateService: { generate: vi.fn() },
    store: { list: () => [current], save, remove: vi.fn() },
    dispatch: { dispatch },
    now: () => current.updatedAt + 1,
  });
  return { original, service, save, dispatch };
}

describe("已保存自动化的启停", () => {
  it.each(["schedule", "idle"] as const)("仅带表达式的旧 %s 可启停并手动执行，不补造计时参数", async (kind) => {
    const legacy = { ...candidate, trigger: { kind, expression: "Legacy" }, extraCandidate: 42 };
    const { service, original, dispatch, save } = fixture(legacy);
    expect(service.list()).toEqual([original]);
    await expect(service.setEnabled("job", false)).resolves.toEqual({ ...original, enabled: false, updatedAt: 3 });
    await expect(service.trigger("job", run)).rejects.toThrow("automation is disabled");
    expect(dispatch).not.toHaveBeenCalled();
    await expect(service.setEnabled("job", true)).resolves.toEqual({ ...original, updatedAt: 4 });
    expect(service.list()).toEqual([{ ...original, updatedAt: 4 }]);
    expect(save).toHaveBeenCalledTimes(2);
    await expect(service.trigger("job", { ...run, trigger: kind })).rejects.toThrow("invalid automation trigger");
    expect(dispatch).not.toHaveBeenCalled();
    await service.trigger("job", run);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      trigger: "manual", candidate: expect.objectContaining({ trigger: legacy.trigger }),
    }));
    await expect(service.confirmCandidate(legacy, "New", "s")).rejects.toThrow("invalid automation candidate");
    await expect(service.updateDefinition("job", {
      ...legacy, trigger: { ...legacy.trigger, expression: "Different" },
    }, "Edit", "s", true)).rejects.toThrow("invalid automation candidate");
    await expect(service.updateDefinition("job", legacy, "Edit", "s", true)).resolves.toMatchObject({
      name: "Edit", targetSessionId: "s", candidate: legacy, loop: original.loop, updatedAt: 5,
    });
    expect(save).toHaveBeenCalledTimes(3);
  });

  it.each([scheduled, idle])("定时 $kind 无有效目标时仍可关闭但不能重新启用", async (trigger) => {
    for (const target of [undefined, "   "]) {
      const { service, save } = fixture({ ...candidate, trigger }, target);
      await service.setEnabled("job", false);
      await expect(service.setEnabled("job", true)).rejects.toThrow("automation target session is required");
      expect(save).toHaveBeenCalledOnce();
      expect(service.list()[0]?.enabled).toBe(false);
    }
  });

  it.each([scheduled, idle, manual])("只改变当前 $kind 的开关和更新时间", async (trigger) => {
    const stored = { ...candidate, trigger, extra: true };
    const { service, original, save } = fixture(stored, trigger.kind === "manual" ? undefined : "s");
    await service.setEnabled("job", false);
    expect(save).toHaveBeenCalledWith({ ...original, enabled: false, updatedAt: 3 });
    await service.setEnabled("job", true);
    expect(save).toHaveBeenLastCalledWith({ ...original, updatedAt: 4 });
  });

  it("无效开关、未知任务和写入失败均不改变原定义", async () => {
    const { service, save, original } = fixture(candidate, "s");
    await expect(service.setEnabled(" ", false)).rejects.toThrow("automation id is required");
    await expect(service.setEnabled("missing", false)).rejects.toThrow("automation not found");
    await expect(service.setEnabled("job", "false" as never)).rejects.toThrow("automation enabled flag is required");
    expect(save).not.toHaveBeenCalled();
    save.mockImplementationOnce(() => { throw new Error("save failed"); });
    await expect(service.setEnabled("job", false)).rejects.toThrow("save failed");
    expect(original.enabled).toBe(true);
    expect(service.list()).toEqual([original]);
  });
});

describe("自动化候选兼容校验", () => {
  const malformed = [
    { trigger: { ...scheduled, everyMs: 0 } },
    { trigger: { ...idle, idleForMs: -5 } },
    { trigger: { ...scheduled, everyMs: undefined } },
    { trigger: { ...idle, idleForMs: null } },
    { trigger: { ...scheduled, everyMs: "1000" } },
    { trigger: { ...idle, idleForMs: 1.5 } },
    { trigger: { kind: "schedule", expression: "Invalid", idleForMs: 200 } },
    { trigger: { kind: "idle", expression: "Invalid", everyMs: 200 } },
    { trigger: { ...scheduled, idleForMs: 100 } },
    { trigger: { ...idle, everyMs: 100 } },
    { trigger: { ...manual, everyMs: 100 } },
    { trigger: { ...manual, idleForMs: undefined } },
    { trigger: { ...manual, expression: " " } },
    { trigger: { kind: "schedule", expression: " " } },
    { actions: [] },
    { actions: [{ kind: "notify", command: "  " }] },
    { constraints: [" "] },
    { reviewSummary: "\t" },
  ].map((overrides) => ({ ...candidate, ...overrides }));

  it.each(malformed)("拒绝畸形记录 %#，不能通过开关或编辑重新写入", async (invalid) => {
    expect(parseStoredCandidate(invalid)).toBeUndefined();
    const { service, save, dispatch } = fixture(invalid as StoredAutomationCandidate, "s");
    expect(service.list()).toEqual([]);
    await expect(service.setEnabled("job", true)).rejects.toThrow("invalid automation candidate");
    await expect(service.trigger("job", run)).rejects.toThrow("invalid automation candidate");
    await expect(service.confirmCandidate(invalid, "New", "s")).rejects.toThrow("invalid automation candidate");
    await expect(service.updateDefinition("job", invalid, "Edit", "s", true)).rejects.toThrow("invalid automation candidate");
    expect(save).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("即使有目标会话，旧表达式、手动和畸形任务也不注册定时器", async () => {
    const candidates = [
      ...malformed,
      { ...candidate, trigger: manual },
      { ...candidate, trigger: { kind: "schedule", expression: "Legacy" } },
      { ...candidate, trigger: { kind: "idle", expression: "Legacy" } },
    ];
    const definitions = candidates.map((item, index) => ({
      ...fixture(item as StoredAutomationCandidate, "s").original, id: String(index),
    }));
    const setTimer = vi.fn();
    const dispatcher = createAutomationDispatcher({ list: () => definitions, trigger: vi.fn(), isIdle: () => true, setTimer });
    try {
      dispatcher.start();
      expect(setTimer).not.toHaveBeenCalled();
    } finally {
      await dispatcher.dispose();
    }
  });
});
