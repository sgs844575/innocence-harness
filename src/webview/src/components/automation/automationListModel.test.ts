import { describe, expect, it } from "vitest";
import type { AutomationDefinition } from "../../../../shared/automationIpc";
import { createT } from "../../lib/i18n";
import { listAfterRead, trialIssue, triggerInfo } from "./automationListModel";

const a: AutomationDefinition = {
  id: "a", name: "Review", enabled: true, createdAt: 1, updatedAt: 4, targetSessionId: "s",
  candidate: { trigger: { kind: "schedule", expression: "Daily", everyMs: 86_400_000 },
    actions: [{ kind: "review", command: "Review." }], constraints: [], reviewSummary: "Review" },
};
const b = { ...a, id: "b" };

describe("定义清单合并", () => {
  it("重读不能撤销其间的更新、删除或新建", () => {
    const edited = { ...b, updatedAt: 7, name: "New" };
    const added = { ...a, id: "c" };
    const known = [a, b];
    expect(listAfterRead([a, b], known, [edited, added], new Set(), new Map())).toEqual([edited, added]);
  });

  it("同版本通知只刷新受影响任务，不能倒退执行进度", () => {
    const version = { ...b, runCount: 3 };
    const before = [a, version];
    const next = listAfterRead([{ ...a }, { ...version }], before, before, new Set(["a"]), new Map());
    expect(next[0]).not.toBe(a);
    expect(next[1]).toBe(version);
    expect(listAfterRead([a, b], before, before, new Set(["b"]), new Map())[1]).toBe(version);
  });

  it("已删除定义不能由迟到清单恢复，新身份可以出现", () => {
    const fresh = { ...b, createdAt: 7, updatedAt: 7 };
    const removed = new Map([[a.id, 1], [b.id, 1]]);
    expect(listAfterRead([a, fresh], [], [], new Set(), removed)).toEqual([fresh]);
  });

  it("查询期间写回新版本，顺序取决于实际运行的阶段、次数与预留时间", () => {
    const run = { id: "r", sessionId: "s", trigger: "idle" as const, reservedAt: 9 };
    const reserved = { ...a, updatedAt: 5, latestRun: { ...run, status: "reserved" as const } };
    const started = { ...reserved, runCount: 1, latestRun: { ...run, status: "running" as const, startedAt: 10 } };
    const done = { ...started, latestRun: { ...started.latestRun, status: "completed" as const, endedAt: 11 } };
    const fresh = { ...done, latestRun: { ...reserved.latestRun, id: "s", reservedAt: 15 } };
    const merge = (live: AutomationDefinition, incoming: AutomationDefinition) =>
      listAfterRead([incoming], [a], [live], new Set([a.id]), new Map())[0];
    for (const [prior, next] of [[reserved, started], [started, done], [done, fresh]] as const) {
      expect(merge(prior, next)).toEqual(next);
      expect(merge(next, prior)).toEqual(next);
    }
  });
});

describe("触发信息与可用性", () => {
  it("时间保持原单位精度，旧无间隔表达式显示手动", () => {
    const t = createT("en-US");
    expect(triggerInfo(a, t)).toMatchObject({ text: "Every 1 day", legacy: false });
    expect(triggerInfo({ ...a, candidate: { ...a.candidate, trigger: {
      kind: "idle", expression: "Precise", idleForMs: 90_500,
    } } }, t)).toMatchObject({ text: "90,500 ms", legacy: true });
    expect(triggerInfo({ ...a, candidate: { ...a.candidate, trigger: {
      kind: "idle", expression: "Legacy",
    } } }, t)).toMatchObject({ kind: "manual", text: "Manual only", legacy: true });
  });

  it("定时无绑定和已失效目标不能改用临时会话", () => {
    const ready = { phase: "ready" as const, targets: [{ value: "s", title: "S", label: "S", chatName: "S", project: "P" }],
      retry() {} };
    expect(trialIssue(a, ready)).toBeUndefined();
    for (const patch of [{ targetSessionId: undefined }, { targetUnavailable: true }, { targetSessionId: "other" }]) {
      expect(trialIssue({ ...a, ...patch }, ready)).toBe("automation.list.targetReason");
    }
    expect(trialIssue({ ...a, maxRuns: 1, runCount: 1 }, ready)).toBe("automation.list.limitAdvice");
  });
});
