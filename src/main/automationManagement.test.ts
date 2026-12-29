import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createAutomationService } from "@innocenceharness/harness-automation";
import type { AutomationSaveRequest, AutomationSaveResult } from "../shared/automationIpc";
import { createAutomationLifecycle } from "./automationLifecycle";
import { createAutomationManagement } from "./automationManagement";
import { automationView } from "./automationResults";
import { createAutomationStore } from "./automationStore";
import { createAutomationTargets } from "./automationTargets";
import { createSession, getSession, initSessionStore, listSessions } from "./sessions";

let dir: string, data: string, file: string;
const draft: AutomationSaveRequest = {
  name: "Scanner", enabled: false, target: { kind: "independent" }, maxRuns: 1,
  candidate: {
    trigger: { kind: "manual", expression: "On demand" }, constraints: [],
    actions: [{ kind: "review", command: "Review edits." }], reviewSummary: "Review",
  },
};

function ok(value: AutomationSaveResult) {
  if (!value.ok) throw new Error(value.reason);
  return value.definition;
}
function fixture() {
  const targets = createAutomationTargets({
    dataRoot: () => data, ready: () => true,
    resolve: (id) => ({ workspaceRoot: getSession(id)?.workspaceRoot ?? "", taskId: "", routeId: "main", recoverable: true }),
  });
  const store = createAutomationStore(file);
  const dispatch = vi.fn();
  const service = createAutomationService({
    candidateService: { generate: vi.fn() }, candidateModel: { value: {}, modelId: "mock", providerId: "fixture" },
    store, now: () => 100, dispatch: { dispatch }, resolveTarget: targets.resolve,
  });
  const changed = vi.fn();
  const lifecycle = createAutomationLifecycle({ controlledService: service, isIdle: () => false, changed });
  const publish = vi.fn();
  const host = createAutomationManagement({
    targets, service: () => service, lifecycle: () => lifecycle, closing: () => false, publish,
    unusedOnDisk: (id) => !createAutomationStore(file).list().some((item) => item.targetSessionId === id),
  });
  return { ...host, service, store, dispatch, lifecycle, publish, changed, targets };
}

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "automation-management-")));
  data = path.join(dir, "data");
  file = path.join(data, "automations.json");
  initSessionStore(data);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

it("保存独立会话、编辑、改绑和删除不执行动作，不清理任何产物", async () => {
  const f = fixture();
  const saved = ok(await f.save(draft));
  expect(saved).toMatchObject({ enabled: false, maxRuns: 1, independent: true });
  expect(saved).not.toHaveProperty("target");
  expect(f.publish).toHaveBeenCalledOnce();
  const root = getSession(saved.targetSessionId!)!.workspaceRoot!;
  fs.writeFileSync(path.join(root, "result"), "keep", "utf8");
  const same: AutomationSaveRequest = {
    ...draft, name: "Check", id: saved.id, expectedUpdatedAt: saved.updatedAt, maxRuns: null,
    target: { kind: "independent", sessionId: saved.targetSessionId },
  };
  const updated = ok(await f.save(same));
  expect(updated.maxRuns).toBeUndefined();
  expect(updated.targetSessionId).toEqual(saved.targetSessionId);
  expect(updated.updatedAt).toBeGreaterThan(saved.updatedAt);
  expect(listSessions()).toHaveLength(1);
  const other = createSession({ workspaceRoot: dir });
  const moved = ok(await f.save({ ...same, expectedUpdatedAt: updated.updatedAt, target: { kind: "session", sessionId: other.id } }));
  expect(moved.targetSessionId).toBe(other.id);
  expect(moved.independent).toBeFalsy();
  expect(f.lifecycle.delete(saved.id, moved.updatedAt)).toBe(true);
  expect(getSession(saved.targetSessionId!)).toBeDefined();
  expect(fs.readFileSync(path.join(root, "result"), "utf8")).toBe("keep");
  expect(f.dispatch).not.toHaveBeenCalled();
  await f.lifecycle.dispose();
});

it("拒绝陈旧、伪造或失效的定义，不创建多余目标", async () => {
  const { save } = fixture();
  const saved = ok(await save({ ...draft, target: { kind: "choose" } }));
  for (const invalid of [
    { name: " " }, { enabled: "yes" }, { maxRuns: 1_000_000 }, { maxRuns: 1.2 }, { maxRuns: 0 },
    { history: [] }, { runCount: 2 }, { target: { kind: "independent", workspaceRoot: dir } },
    { candidate: { ...draft.candidate, actions: [] } }, { candidate: { ...draft.candidate, arbitrary: true } },
    { candidate: { ...draft.candidate, trigger: { kind: "idle", expression: "old" } } },
  ]) expect(await save({ ...draft, ...invalid } as AutomationSaveRequest)).toEqual({ ok: false, reason: "invalid" });
  expect(await save({ ...draft, id: saved.id, expectedUpdatedAt: 0 })).toEqual({ ok: false, reason: "stale" });
  expect(await save({ ...draft, target: { kind: "independent", sessionId: "other" } })).toEqual({ ok: false, reason: "target" });
  expect(await save({ ...draft, target: { kind: "session", sessionId: "invalid" } })).toEqual({ ok: false, reason: "target" });
  expect(listSessions()).toHaveLength(0);
});

it("原子写入失败清理新建空目录，重试后两个编辑只允许当前版本生效", async () => {
  const f = fixture();
  vi.spyOn(f.store, "save").mockImplementationOnce(() => { throw new Error("private"); });
  expect(await f.save(draft)).toEqual({ ok: false, reason: "storage" });
  expect(listSessions()).toHaveLength(0);
  expect(fs.readdirSync(path.join(data, "automation-workspaces"))).toHaveLength(0);
  const saved = ok(await f.save(draft));
  const request = { ...draft, id: saved.id, expectedUpdatedAt: saved.updatedAt };
  const results = await Promise.all(["A", "B"].map((name) => f.save({ ...request, name })));
  expect(results.filter(({ ok }) => ok)).toHaveLength(1);
  expect(results.find(({ ok }) => !ok)).toEqual({ ok: false, reason: "stale" });
  expect(listSessions()).toHaveLength(2);
  await f.lifecycle.dispose();
});

it("旧间隔与表达式原样保存，新时间按整分钟验证，绑定不得被自动替换", async () => {
  const f = fixture();
  const bound = createSession({ workspaceRoot: dir });
  const target = { kind: "session" as const, sessionId: bound.id };
  const candidate = (ms: number) => ({ ...draft.candidate, trigger: { kind: "schedule" as const, expression: "periodic", everyMs: ms } });
  for (const ms of [59_999, 60_001, 43_201 * 60_000]) {
    expect(await f.save({ ...draft, target, candidate: candidate(ms) })).toMatchObject({ reason: "invalid" });
  }
  for (const ms of [60_000, 43_200 * 60_000]) expect((await f.save({ ...draft, target, candidate: candidate(ms) })).ok).toBe(true);
  f.store.save({ id: "legacy", candidate: candidate(1010), targetSessionId: bound.id, enabled: false, name: "Original", createdAt: 1, updatedAt: 1 });
  const saved = ok(await f.save({ ...draft, id: "legacy", expectedUpdatedAt: 1, target, candidate: candidate(1010) }));
  expect(saved.candidate.trigger).toEqual(candidate(1010).trigger);
  f.store.save({ id: "untimed", candidate: { ...draft.candidate, trigger: { kind: "idle", expression: "old" } },
    enabled: false, name: "Original", createdAt: 1, updatedAt: 1 });
  const old = ok(await f.save({ ...draft, id: "untimed", expectedUpdatedAt: 1, target: { kind: "choose" },
    candidate: { ...draft.candidate, trigger: { kind: "idle", expression: "old" } } }));
  expect(old.candidate.trigger).toEqual({ kind: "idle", expression: "old" });
  await f.lifecycle.dispose();
});

it("数据根转移和定义写入互斥，失败可重试，成功等待重启", async () => {
  const f = fixture();
  const save = f.save(draft);
  const change = vi.fn(async () => ({ ok: true }));
  expect((await f.migrate(change)).ok).toBe(false);
  expect(change).not.toHaveBeenCalled();
  expect((await save).ok).toBe(true);
  await f.migrate(async () => {
    expect(await f.save(draft)).toMatchObject({ reason: "unavailable" });
    return { ok: false };
  });
  expect(f.available()).toBe(true);
  await f.migrate(change);
  expect(f.available()).toBe(false);
  expect(await f.save(draft)).toMatchObject({ reason: "unavailable" });
});

it("原文档不可读时不分配会话，已提交但回读失败时不撤销真实绑定", async () => {
  const f = fixture();
  vi.spyOn(f.service, "list").mockImplementationOnce(() => { throw new Error("bad document"); });
  expect(await f.save(draft)).toMatchObject({ reason: "storage" });
  expect(listSessions()).toHaveLength(0);
  expect(fs.existsSync(path.join(data, "automation-workspaces"))).toBe(false);
  vi.spyOn(f.store, "save").mockImplementationOnce((def) => {
    createAutomationStore(file).save(def);
    throw new Error("lost reply");
  });
  expect(await f.save(draft)).toMatchObject({ reason: "storage" });
  const target = createAutomationStore(file).list()[0]!.targetSessionId!;
  expect(listSessions().map((item) => item.id)).toEqual([target]);
  expect(fs.existsSync(getSession(target)!.workspaceRoot!)).toBe(true);
});

it("窗口已关闭时变更通知失败不能把已保存的任务误报为失败", async () => {
  const f = fixture();
  f.changed.mockImplementation(() => { throw new Error("gone"); });
  f.publish.mockImplementation(() => { throw new Error("gone"); });
  const saved = ok(await f.save(draft));
  expect(f.service.list().map((item) => item.id)).toEqual([saved.id]);
  expect(listSessions()).toHaveLength(1);
});

it.each([true, false])("编辑经界面投影的旧触发和约束，保留动作、表达式和精确间隔的扩展字段 %s", async (timed) => {
  const f = fixture();
  const targetSessionId = createSession({ workspaceRoot: dir }).id;
  const trigger = { kind: "schedule" as const, expression: "old", extra: true, ...(timed && { everyMs: 1010 }) };
  const actions = [{ kind: "review" as const, command: "Review.", extra: 123 }];
  f.store.save({ id: "job", enabled: false, createdAt: 1, updatedAt: 1, name: "old", targetSessionId,
    candidate: { ...draft.candidate, trigger, actions } });
  const exposed = automationView(f.service.list()[0]!, f.targets);
  expect(exposed.candidate.actions[0]).not.toHaveProperty("extra");
  const update: AutomationSaveRequest = { ...draft, id: exposed.id, expectedUpdatedAt: exposed.updatedAt, name: "new",
    target: { kind: "session", sessionId: targetSessionId }, candidate: exposed.candidate };
  const rename = ok(await f.save(update));
  ok(await f.save({ ...update, expectedUpdatedAt: rename.updatedAt, candidate: { ...update.candidate, constraints: ["Check"] } }));
  expect(createAutomationStore(file).list()[0]!.candidate).toMatchObject({ trigger, actions, constraints: ["Check"] });
});
