import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  assertAutomationProgress, automationLimitReached,
  type AutomationDefinition, type AutomationRun, type AutomationTarget,
} from "../src";

const target: AutomationTarget = {
  sessionId: "s", sessionCreatedAt: 1, taskId: "", routeId: "main", workspaceId: "a".repeat(64),
};
const run: AutomationRun = {
  id: "automation_" + randomUUID(), definitionUpdatedAt: 2, trigger: "manual", target,
  reservedAt: 3, startedAt: 4, endedAt: 5, status: "completed",
};
const base: AutomationDefinition = {
  id: "a", name: "Check", enabled: true, createdAt: 1, updatedAt: 2,
  candidate: {
    trigger: { kind: "manual", expression: "On demand" }, actions: [{ kind: "review", command: "Check" }],
    constraints: [], reviewSummary: "Check",
  },
};
const progress = { ...base, targetSessionId: "s", target, runCount: 1, history: [run] };
const invalid = (changes: Record<string, unknown>) =>
  expect(() => assertAutomationProgress({ ...progress, ...changes } as AutomationDefinition)).toThrow("automation");

describe("运行记录与计数校验", () => {
  it("旧任务、定义扩展、独立目标与已调低的上限可按原值保留", () => {
    expect(() => assertAutomationProgress(base)).not.toThrow();
    const changed = { ...progress, extra: true, independent: true, maxRuns: 1, runCount: 124 };
    expect(() => assertAutomationProgress(changed)).not.toThrow();
    expect(automationLimitReached(base)).toBe(false);
    expect(automationLimitReached(changed)).toBe(true);
    expect(automationLimitReached({ ...changed, maxRuns: 124 })).toBe(true);
    expect(automationLimitReached({ ...changed, maxRuns: 999_999 })).toBe(false);
    const route = { ...target, taskId: "task-1", routeId: "route.one" };
    expect(() => assertAutomationProgress({ ...progress, target: route })).not.toThrow();
  });

  it("拒绝越界时间、次数、失去证明的独立工作区、损坏目标以及额外跳转字段", () => {
    for (const value of [-1, 0.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", null]) {
      invalid({ runCount: value });
      invalid({ maxRuns: value });
      invalid({ updatedAt: value });
      invalid({ createdAt: value });
    }
    for (const change of [
      { maxRuns: 0 }, { maxRuns: 1_000_000 }, { runCount: 0 }, { history: null }, { history: {} },
      { target: null }, { targetSessionId: "other" }, { independent: 1 }, { target: undefined, independent: true },
      { target: { ...target, taskId: "task" }, independent: true },
    ]) invalid(change);
    for (const bad of [
      { sessionId: "a.b" }, { sessionId: "x".repeat(129) }, { sessionId: "-bad" }, { sessionCreatedAt: -1 },
      { taskId: "a/b" }, { taskId: ".." }, { routeId: ".git" }, { routeId: "unbound" },
      { taskId: "task", routeId: "../main" }, { workspaceId: "x".repeat(64) }, { workspaceId: "a".repeat(63) },
      { path: "private" },
    ]) {
      const wrong = { ...target, ...bad };
      invalid({ targetSessionId: wrong.sessionId, target: wrong });
      invalid({ history: [{ ...run, target: wrong }] });
    }
  });

  it("保留完整终态及排队结束的区别，拒绝伪造状态、额外正文和倒序", () => {
    const { startedAt, endedAt, ...queued } = run;
    for (const item of [
      { ...queued, status: "reserved" }, { ...queued, startedAt, status: "running" },
      ...["cancelled", "failed", "interrupted"].map((status) => ({ ...queued, endedAt, status })),
      ...["completed", "cancelled", "failed", "unknown"].map((status) => ({ ...run, status })),
    ]) expect(() => assertAutomationProgress({ ...progress, history: [item as AutomationRun] })).not.toThrow();
    for (const bad of [
      { id: "" }, { id: "automation_wrong" }, { trigger: "other" }, { status: "done" }, { status: "running" },
      { status: "reserved" }, { status: "interrupted" }, { status: "unknown", startedAt: undefined },
      { definitionUpdatedAt: 9 }, { reservedAt: -1 }, { startedAt: 2 }, { endedAt: 3 },
      { startedAt: undefined }, { endedAt: undefined }, { response: "private" }, { error: "private" },
    ]) invalid({ history: [{ ...run, ...bad }] });
    invalid({ runCount: 2, history: [run, run] });
    invalid({ runCount: 2, history: [{ ...run, id: "automation_" + randomUUID(), reservedAt: 4 }, run] });
    const history = Array.from({ length: 101 }, (_, i) => ({
      ...run, id: "automation_" + randomUUID(), reservedAt: 3 + i, startedAt: 3 + i, endedAt: 3 + i,
    }));
    invalid({ runCount: 101, history });
    expect(() => assertAutomationProgress({ ...progress, history: history.slice(1), runCount: 101 })).not.toThrow();
  });
});
