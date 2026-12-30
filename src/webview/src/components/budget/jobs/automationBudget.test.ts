import { describe, expect, it } from "vitest";
import type { BudgetChange } from "../../../../../shared/budgetIpc";
import { automationBlock, automationSubject, sessionSubject } from "./automationBudget";

const notice: BudgetChange = {
  event: "blocked", reason: "limit", target: { kind: "session", id: "chat" },
  source: { kind: "automation", id: "job", sessionId: "chat", started: false },
};

describe("自动化预算归属", () => {
  it("会话身份或可见代次缺失、固定绑定不符或已不可用时没有关联写入口", () => {
    const task = {
      id: "job", name: "Check", createdAt: 1, updatedAt: 2, enabled: true, targetSessionId: "chat",
      candidate: { trigger: { kind: "manual" as const, expression: "Once" }, actions: [],
        constraints: [], reviewSummary: "Check files" },
    };
    const target = { value: "chat", label: "Project · chat · Same", title: "Same", chatName: "Same",
      project: "Project", generation: 1, createdAt: 4 };
    const valid = automationSubject(task, target);
    expect(sessionSubject(valid)?.expected.session).toEqual({ id: "chat", createdAt: 4 });
    for (const association of [
      automationSubject(task, { ...target, createdAt: undefined }),
      automationSubject(task, { ...target, generation: undefined }),
      automationSubject(task, { ...target, value: "other" }),
      automationSubject({ ...task, targetUnavailable: true }, target),
    ]) {
      expect(sessionSubject(association)).toBeUndefined();
      expect(association.expected.session).toBeUndefined();
    }
  });
  it("同名目标与其他来源、缺少真实拦截证据或关联有误时都不声明计次", () => {
    expect(automationBlock("other", notice)).toBeUndefined();
    for (const invalid of [
      undefined, { ...notice, source: undefined }, { ...notice, event: "limit" as const },
      { ...notice, source: { kind: "background" as const, sessionId: "chat" } },
      { ...notice, target: { kind: "session" as const, id: "other" } },
      { ...notice, target: { kind: "automation" as const, id: "other" } },
    ]) expect(automationBlock("job", invalid)).toBeUndefined();
  });

  it("按实际受限范围展示启动前或启动后，登记异常不假定已知金额到限", () => {
    expect(automationBlock("job", notice)).toMatchObject({ target: notice.target, detail: "stopReason", stage: "before" });
    expect(automationBlock("job", { ...notice, target: { kind: "automation", id: "job" }, reason: "storage",
      source: { kind: "automation", id: "job", sessionId: "chat", started: true } }))
      .toMatchObject({ target: { kind: "automation", id: "job" }, detail: "storage", stage: "after" });
  });
});
