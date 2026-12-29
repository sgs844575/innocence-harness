import { describe, expect, it, vi } from "vitest";
import { createAutomationService } from "../src";
import { candidate, fixture, manual, run, target } from "./historyFixture";

describe("保存定义和版本", () => {
  it("创建即停用，目标在入库前确认；重复创建、过期编辑和旧开关不得覆盖", async () => {
    const { current, service, store, changed, dispatch } = fixture();
    const first = await service.confirmCandidate(candidate, "A", "s", { enabled: false, maxRuns: 1, independent: true });
    expect(first).toMatchObject({ target, independent: true, enabled: false, maxRuns: 1, createdAt: 5, updatedAt: 5 });
    await expect(service.trigger(first.id, run)).rejects.toThrow("disabled");
    await expect(service.confirmCandidate(candidate, "Other", "s")).rejects.toThrow();
    await expect(service.setEnabled(first.id, true, 5)).resolves.toMatchObject({ updatedAt: 6, enabled: true });
    await expect(service.setEnabled(first.id, true, 5)).rejects.toThrow("stale");
    await expect(service.updateDefinition(first.id, candidate, "Old", "s", true, { expectedUpdatedAt: 5 })).rejects.toThrow("stale");
    expect(() => service.deleteDefinition(first.id, 5)).toThrow("stale");
    const enabled = current();
    await expect(service.setEnabled(first.id, true, 6)).resolves.toEqual(enabled);
    await expect(service.updateDefinition(first.id, candidate, "A", "s", true, { expectedUpdatedAt: 6 })).resolves.toEqual(enabled);
    expect(current()).toEqual(enabled);
    expect(store.save).toHaveBeenCalledTimes(2);
    expect(changed).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(service.deleteDefinition(first.id, 6)).toBe(true);
  });

  it("更新保留原定义扩展、循环和额度；显式清除上限和改绑不沿用旧目标身份", async () => {
    const { current, service, rows } = fixture();
    const first = await service.confirmCandidate(candidate, "A", "s", { maxRuns: 3, independent: true });
    const loop = { loopFile: "plan.md", pacing: { minMs: 10 } };
    const extended = { ...first, firstParty: "keep", loop, runCount: 2 };
    rows.set(first.id, extended);
    const next = await service.updateDefinition(first.id, candidate, "B", "s", true, { maxRuns: 1 });
    expect(next).toMatchObject({ ...extended, name: "B", maxRuns: 1, updatedAt: 6 });
    const moved = await service.updateDefinition(first.id, candidate, "B", "other", true, { maxRuns: null });
    expect(moved).toMatchObject({ loop, runCount: 2, target: { ...target, sessionId: "other" }, updatedAt: 7 });
    expect(moved.maxRuns).toBeUndefined();
    expect(moved.independent).toBeFalsy();
    await service.updateDefinition(first.id, manual, "C", undefined, true);
    expect(current().target).toBeUndefined();
    expect(current().targetSessionId).toBeUndefined();
  });

  it("相同会话被替换时不能重签目标、改名或启用，允许停用和改绑其他会话", async () => {
    const { current, service, resolveTarget, store } = fixture();
    const first = await service.confirmCandidate(candidate, "A", "s", { independent: true });
    resolveTarget.mockImplementation((sessionId) => ({ ...target, sessionId, workspaceId: "b".repeat(64) }));
    await expect(service.updateDefinition(first.id, candidate, "B", "s", true)).rejects.toThrow("target");
    await service.setEnabled(first.id, false);
    await expect(service.setEnabled(first.id, true)).rejects.toThrow("target");
    expect(current()).toMatchObject({ ...first, enabled: false, updatedAt: 6 });
    expect(store.save).toHaveBeenCalledTimes(2);
    await expect(service.updateDefinition(first.id, candidate, "B", "other", false)).resolves.toMatchObject({
      target: { sessionId: "other", workspaceId: "b".repeat(64) },
    });
  });

  it("不接收无效上限、开关、伪造版本、独立目标或无效时钟", async () => {
    const { service, store, options } = fixture();
    for (const invalid of [
      { enabled: 0 }, { independent: "yes" }, { expectedUpdatedAt: 0 },
      ...[0, -1, 1.1, 1_000_000, "one", Number.NaN].map((maxRuns) => ({ maxRuns })),
    ]) await expect(service.confirmCandidate(candidate, "A", "s", invalid as never)).rejects.toThrow();
    await expect(service.confirmCandidate(manual, "A", undefined, { independent: true })).rejects.toThrow();
    for (const time of [Infinity, -1, 1.5]) {
      await expect(createAutomationService({ ...options, now: () => time }).confirmCandidate(manual, "A")).rejects.toThrow();
    }
    expect(store.save).not.toHaveBeenCalled();
  });

  it.each(["schedule", "idle"] as const)("真实 %s 的新周期仅允许 1 至 43200 整分钟，原值可保留", async (kind) => {
    const { service, store, rows } = fixture();
    const every = (ms: number) => ({ ...candidate, trigger: {
      kind, expression: "Timer", ...(kind === "schedule" ? { everyMs: ms } : { idleForMs: ms }),
    } });
    for (const ms of [1, 59_999, 60_001, 43_201 * 60_000]) {
      await expect(service.confirmCandidate(every(ms), "A", "s")).rejects.toThrow("candidate");
    }
    const first = await service.confirmCandidate(every(43_200 * 60_000), "A", "s");
    rows.set(first.id, { ...first, candidate: every(10_000) as typeof candidate });
    await expect(service.updateDefinition(first.id, every(10_000), "B", "s", true)).resolves.toMatchObject({
      candidate: every(10_000),
    });
    await expect(service.updateDefinition(first.id, every(10_001), "B", "s", true)).rejects.toThrow("candidate");
    await service.updateDefinition(first.id, every(60_000), "B", "s", true);
    expect(store.save).toHaveBeenCalledTimes(3);
  });

  it("对无接入端口的旧服务禁止绕开历史和上限", async () => {
    const { service, options, dispatch, rows } = fixture();
    const first = await service.confirmCandidate(manual, "A");
    const old = createAutomationService({ ...options, resolveTarget: undefined, changed: vi.fn() });
    for (const extension of [{ maxRuns: 1 }, { runCount: 1 }, { history: [] }, { target, targetSessionId: "s" }]) {
      rows.set(first.id, { ...first, ...extension });
      await expect(old.trigger(first.id, run)).rejects.toThrow();
    }
    expect(dispatch).not.toHaveBeenCalled();
  });
});
