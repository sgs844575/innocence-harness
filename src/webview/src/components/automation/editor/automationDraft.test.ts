import { describe, expect, it } from "vitest";
import type { AutomationCandidate, AutomationDefinition } from "../../../../../shared/automationIpc";
import type { AutomationEditorProps } from "../contracts";
import { applyCandidate, createDraft, needsConfirmation, prepareSave, supportsGeneration } from "./automationDraft";

const candidate: AutomationCandidate = {
  trigger: { kind: "manual", expression: "On request" },
  actions: [{ kind: "review", command: "Keep this\n  exact." }],
  constraints: ["No edits."], reviewSummary: "Review changes.",
};
const old: AutomationDefinition = {
  id: "a", name: "Check", candidate, createdAt: 1, updatedAt: 8, enabled: true, runCount: 4,
};
const chat = { value: "full-chat-id", project: "proj", chatName: "Chat", label: "proj · t-id · Chat", title: "proj · full-chat-id · Chat" };
const ready: AutomationEditorProps["sessions"] = { phase: "ready", retry() {}, targets: [chat] };
const initial = createDraft(old, ready);

describe("自动化编辑稿", () => {
  it("新建手动、运行时选择、一次、停用，首次保存仅提交允许的字段", () => {
    const draft = createDraft();
    expect(draft).toMatchObject({ name: "", trigger: "manual", target: "choose", limit: "1", unlimited: false, enabled: false });
    expect(prepareSave(draft, undefined, ready).errors).toMatchObject({ name: "needName", "action-0": "needAction", summary: "needSummary" });
    const changed = { ...applyCandidate(draft, candidate), name: " Check " };
    expect(prepareSave(changed, undefined, ready).request).toEqual({
      name: "Check", candidate, enabled: false, target: { kind: "choose" }, maxRuns: 1,
    });
  });

  it("只替换规则，保留名称、既有会话、累计上限、启用和版本", () => {
    const item = { ...old, targetSessionId: chat.value, maxRuns: 42 };
    const generated: AutomationCandidate = { ...candidate, trigger: { kind: "idle", expression: "After a day", idleForMs: 86_400_000 } };
    const draft = applyCandidate(createDraft(item, ready), generated);
    expect(draft).toMatchObject({ trigger: "idle", interval: "1", unit: "day" });
    expect(prepareSave(draft, item, ready).request).toEqual({
      id: old.id, expectedUpdatedAt: 8, expectedActiveRunId: null, name: "Check", enabled: true, candidate: generated,
      target: { kind: "session", sessionId: chat.value }, maxRuns: 42,
    });
  });

  it.each(["0", "1.2", "1e2", " 2", "43201", "9007199254740992"])("不放行无效计划 %s", interval => {
    const draft = { ...initial, trigger: "schedule" as const, unit: "minute" as const, interval };
    expect(prepareSave(draft, old, ready)).toMatchObject({ errors: { interval: "range", target: "requiredTarget" } });
  });

  it.each(["0", "3.5", " 8", "1000000", "1e4"])("拒绝无效上限 %s 和空白约束", limit => {
    expect(prepareSave({ ...initial, limit, unlimited: false, constraints: [" "] }, old, ready).errors)
      .toMatchObject({ limit: "needLimit", "rule-0": "needRule" });
  });

  it("允许手动不限次，周期与空闲均按整分钟折算，最多 30 天", () => {
    expect(prepareSave(initial, old, ready).request?.maxRuns).toBeNull();
    const draft = { ...initial, trigger: "schedule" as const, interval: "30", unit: "day" as const, target: "independent" as const };
    expect(prepareSave(draft, old, ready).request).toMatchObject({
      target: { kind: "independent" }, candidate: { trigger: { kind: "schedule", everyMs: 2_592_000_000 } },
    });
    expect(prepareSave({ ...draft, trigger: "idle", unit: "hour", interval: "720" }, old, ready).request?.candidate.trigger)
      .toMatchObject({ kind: "idle", idleForMs: 2_592_000_000 });
    expect(prepareSave({ ...draft, interval: "31" }, old, ready).errors).toEqual({ interval: "range" });
  });

  it("旧表达式只能手动执行。显式补齐时间后需要固定目标", () => {
    const legacy: AutomationDefinition = { ...old, candidate: { ...candidate, trigger: { kind: "idle", expression: "later" } } };
    const draft = createDraft(legacy, ready);
    expect(draft.keep).toBe(true);
    expect(prepareSave(draft, legacy, ready).request?.candidate).toEqual(legacy.candidate);
    expect(prepareSave({ ...draft, keep: false }, legacy, ready).errors).toEqual({ target: "requiredTarget" });
  });

  it.each([90_500, 60_000, 43_201 * 60_000])("旧毫秒值 %i 保留，生成的新计划不能冒用旧值", everyMs => {
    const generated: AutomationCandidate = { ...candidate, trigger: { kind: "schedule", expression: "check", everyMs } };
    const item = { ...old, targetSessionId: chat.value, candidate: generated };
    const draft = createDraft(item, ready);
    expect(prepareSave(draft, item, ready).request?.candidate).toEqual(generated);
    const generatedDraft = applyCandidate(createDraft({ ...item, candidate }, ready), generated);
    expect(!!prepareSave(generatedDraft, { ...item, candidate }, ready).errors.interval).toBe(everyMs !== 60_000);
  });

  it("原独立会话保留身份，只有明确新建才请求空工作区", () => {
    const item = { ...old, independent: true, targetSessionId: chat.value };
    const draft = createDraft(item, ready);
    expect(prepareSave(draft, item, ready).request?.target).toEqual({ kind: "independent", sessionId: chat.value });
    expect(prepareSave({ ...draft, target: "independent" }, item, ready).request?.target).toEqual({ kind: "independent" });
    expect(prepareSave(draft, { ...item, targetUnavailable: true }, ready).request).toBeUndefined();
    expect(prepareSave(draft, item, { ...ready, targets: [] }).request).toBeUndefined();
    expect(prepareSave(draft, item, { ...ready, phase: "failed" }).request).toBeUndefined();
  });

  it("在途改任务需核实，额度单独变动仅影响排队，计数从不回写", () => {
    const running: AutomationDefinition = { ...old, latestRun: { status: "running", id: "r", sessionId: "s", trigger: "manual", reservedAt: 1 } };
    const request = prepareSave(initial, running, ready).request!;
    expect(request.expectedActiveRunId).toBe("r");
    expect(request).not.toHaveProperty("runCount");
    expect(needsConfirmation(running, request)).toBe(false);
    expect(needsConfirmation(running, { ...request, name: "Renamed" })).toBe(true);
    expect(needsConfirmation(running, { ...request, enabled: false })).toBe(true);
    expect(needsConfirmation(running, { ...request, maxRuns: 5 })).toBe(false);
    expect(needsConfirmation({ ...running, latestRun: { ...running.latestRun!, status: "reserved" } }, { ...request, maxRuns: 5 })).toBe(true);
  });

  it("会话更换项目或同号删除后重现须重新明确选择", () => {
    const item = { ...old, targetSessionId: chat.value };
    const draft = createDraft(item, ready);
    for (const next of [{ path: "/other" }, { createdAt: 99 }, { generation: 4 }]) {
      const list = { ...ready, targets: [{ ...chat, ...next }] };
      expect(prepareSave(draft, item, list).errors).toMatchObject({ chat: "changedTarget" });
      expect(prepareSave({ ...draft, selected: list.targets[0] }, item, list).request).toBeDefined();
    }
  });

  it("仅已知无法生成的活动模型禁止请求，旧式未知能力交给宿主判断", () => {
    const settings = (extra: object) => ({
      profiles: [{ id: "p", enabled: true, apiKey: "fixture", models: [{ id: "m", ...extra }] }],
      activeProfileId: "p", activeModel: "m",
    }) as Parameters<typeof supportsGeneration>[0];
    expect(supportsGeneration(settings({}))).toBe(true);
    for (const unavailable of [{ structuredOutput: false }, { inputModalities: [] }, { outputModalities: ["vector"] }, { capabilities: ["rerank"] }]) {
      expect(supportsGeneration(settings(unavailable))).toBe(false);
    }
  });
});
