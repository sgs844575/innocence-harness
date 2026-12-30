import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AutomationSaveRequest } from "../shared/automationIpc";
import { initAppDataRoot } from "./appDataRoot";
import { createAutomationHost } from "./automationHost";
import type { AutomationRuntimePort } from "./automationRuntimeAdapter";
import { markObservedReplyCompleted } from "./automationReplyObserver";
import { archiveSession, createSession, getSession, initSessionStore, insertAutomationTurn } from "./sessions";

let dir: string, root: string, id: string;
let request: AutomationSaveRequest;
let host: ReturnType<typeof createAutomationHost>;
const send = vi.fn<AutomationRuntimePort["send"]>();
const idle = vi.fn(() => true);
const generate = vi.fn();
const unsubscribe = vi.fn();
const changed = vi.fn();
const checkRun = vi.fn();
const build = () => createAutomationHost({
  checkRun,
  runtime: { send }, model: generate, ready: () => true, closing: () => false,
  resolve: (id) => ({ taskId: "", routeId: "main", recoverable: true, workspaceRoot: getSession(id)!.workspaceRoot! }),
  binding: () => undefined, route: () => undefined,
  publish: (event) => {
    if (event) insertAutomationTurn(event.sessionId, event.index, event.prompt, event.assistant);
  },
  review: async () => undefined,
  changed, isIdle: idle, onActivity: () => unsubscribe, warn: vi.fn(),
});

beforeEach(() => {
  vi.clearAllMocks();
  checkRun.mockReset();
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "auto-host-")));
  initAppDataRoot(path.join(dir, "data"));
  initSessionStore(path.join(dir, "data"));
  root = path.join(dir, "work");
  fs.mkdirSync(root);
  id = createSession({ workspaceRoot: root }).id;
  request = {
    name: "Inspect", enabled: true, target: { kind: "session", sessionId: id }, maxRuns: 1,
    candidate: { trigger: { kind: "schedule", expression: "Each minute", everyMs: 60_000 },
      actions: [{ kind: "review", command: "Review files." }], reviewSummary: "Review", constraints: ["Read only."] },
  };
  send.mockImplementation(async (input) => {
    input.onDisposition?.("started");
    input.beforePrompt?.(root);
    input.onTurnStart?.();
    markObservedReplyCompleted(input.messageId, false);
  });
  vi.useFakeTimers();
  host = build();
  host.startAutomationLifecycle();
});
afterEach(async () => {
  await host.disposeAutomationLifecycle();
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

it.each(["schedule", "idle", "test"] as const)("来源 %s 共用上限、原始会话、转录与约束，重启不自动重跑", async (source) => {
  if (source === "idle") request.candidate.trigger = { kind: "idle", expression: "Idle", idleForMs: 60_000 };
  const saved = await host.saveAutomation(request);
  if (!saved.ok) throw new Error(saved.reason);
  expect(send).not.toHaveBeenCalled();
  const job = saved.definition;
  const once = { sessionId: id, id: job.id, updatedAt: job.updatedAt, testRun: true as const };
  if (source === "test") expect(await host.runAutomationOnce(once)).toEqual({ status: "completed" });
  else await vi.advanceTimersByTimeAsync(60_000);
  expect(send).toHaveBeenCalledOnce();
  const actual = send.mock.calls[0]![0];
  expect(actual.text).toContain("Read only.");
  expect(actual.text).toContain("Review files.");
  const rows = host.automationHistory(job.id);
  expect(rows).toMatchObject([{ id: actual.messageId, sessionId: id, status: "completed", trigger: source === "test" ? "manual" : source }]);
  expect(rows[0]?.startedAt).toBeDefined();
  expect(getSession(id)?.messages.map((item) => item.id)).toEqual([actual.messageId + "_prompt", actual.messageId]);
  expect(host.listAutomations()[0]).toMatchObject({ runCount: 1, maxRuns: 1, updatedAt: job.updatedAt });
  expect(await host.runAutomationOnce(once)).toEqual({ status: "failed" });
  await vi.advanceTimersByTimeAsync(180_000);
  expect(send).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  await host.disposeAutomationLifecycle();
  expect(unsubscribe).toHaveBeenCalledOnce();
  host = build();
  host.startAutomationLifecycle();
  await vi.advanceTimersByTimeAsync(180_000);
  expect(host.automationHistory(job.id)).toEqual(rows);
  expect(send).toHaveBeenCalledOnce();
  expect(generate).not.toHaveBeenCalled();
});

it("旧触发入口不能冒称定时来源、改写路由或绕过剩余次数", async () => {
  const saved = await host.saveAutomation(request);
  if (!saved.ok) throw new Error(saved.reason);
  const input = { id: saved.definition.id, sessionId: id, routeId: "main", trigger: "manual" as const };
  await expect(host.triggerAutomation({ ...input, trigger: "schedule" })).rejects.toThrow();
  await expect(host.triggerAutomation({ ...input, routeId: "branch" })).rejects.toThrow();
  await expect(host.triggerAutomation({ ...input, taskId: "spoof" })).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  await host.triggerAutomation(input);
  await expect(host.triggerAutomation(input)).rejects.toThrow();
  expect(send).toHaveBeenCalledOnce();
  expect(host.automationHistory(input.id)).toMatchObject([{ trigger: "manual", status: "completed" }]);
});

it("预算已达限时唤醒与试运行均不增加次数和失败历史，排队后才到限仍在开始前拦截", async () => {
  const saved = await host.saveAutomation(request);
  if (!saved.ok) throw new Error(saved.reason);
  const job = saved.definition;
  const once = { id: job.id, sessionId: id, updatedAt: job.updatedAt, testRun: true as const };
  checkRun.mockImplementation(() => { throw new Error("limit"); });
  await vi.advanceTimersByTimeAsync(180_000);
  expect(await host.runAutomationOnce(once)).toEqual({ status: "failed" });
  expect(checkRun).toHaveBeenCalledWith(job.id, job.createdAt, id, "schedule");
  expect(checkRun).toHaveBeenLastCalledWith(job.id, job.createdAt, id, "manual");
  expect(host.automationHistory(job.id)).toEqual([]);
  expect(send).not.toHaveBeenCalled();
  checkRun.mockImplementationOnce(() => {});
  expect(await host.runAutomationOnce(once)).toEqual({ status: "failed" });
  expect(host.automationHistory(job.id)).toMatchObject([{ status: "failed" }]);
  expect(host.listAutomations()[0]!.runCount).toBe(0);
  expect(getSession(id)?.messages).toHaveLength(0);
  checkRun.mockReset();
  expect(await host.runAutomationOnce(once)).toEqual({ status: "completed" });
  expect(host.listAutomations()[0]!.runCount).toBe(1);
});

it("删除或归档目标不能回退到默认项目，停用仍可用，旧版删除请求不能删掉新版本", async () => {
  const saved = await host.saveAutomation(request);
  if (!saved.ok) throw new Error(saved.reason);
  const job = saved.definition;
  archiveSession(id, true);
  await vi.advanceTimersByTimeAsync(65_000);
  expect(send).not.toHaveBeenCalled();
  expect(host.listAutomations()[0]?.targetUnavailable).toBe(true);
  const disabled = await host.setAutomationEnabled(job.id, false, job.updatedAt);
  expect(disabled.enabled).toBe(false);
  expect(() => host.deleteAutomation(job.id, job.updatedAt)).toThrow();
  expect(host.deleteAutomation(job.id, disabled.updatedAt)).toBe(true);
  expect(host.listAutomations()).toEqual([]);
});

it("旧定义首次可信读取后绑定目录，列表不写盘，同路径替换后调度和试运行都拒绝", async () => {
  await host.disposeAutomationLifecycle();
  const file = path.join(dir, "data", "automations.json");
  const legacy = JSON.stringify({ version: 1, definitions: [{
    id: "legacy", targetSessionId: id, name: "Existing", enabled: true, candidate: request.candidate,
    createdAt: 1, updatedAt: 1,
  }] });
  fs.writeFileSync(file, legacy, "utf8");
  host = build();
  host.startAutomationLifecycle();
  expect(host.listAutomations()[0]!.targetUnavailable).toBeUndefined();
  expect(fs.readFileSync(file, "utf8")).toBe(legacy);
  fs.renameSync(root, root + ".original");
  fs.mkdirSync(root);
  expect(host.listAutomations()[0]!.targetUnavailable).toBe(true);
  await vi.advanceTimersByTimeAsync(65_000);
  expect(await host.runAutomationOnce({ id: "legacy", updatedAt: 1, sessionId: id, testRun: true })).toEqual({ status: "failed" });
  expect(send).not.toHaveBeenCalled();
  expect(fs.readFileSync(file, "utf8")).toBe(legacy);
});

it.each(["reserved", "running"])("同一编辑版本的 %s 运行已改变时不沿用旧确认，也不新建独立目录", async (phase) => {
  const saved = await host.saveAutomation(request);
  if (!saved.ok) throw new Error(saved.reason);
  const { id: job, updatedAt } = saved.definition;
  let release!: () => void;
  let ready!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>(resolve => { ready = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  send.mockImplementationOnce(async (input) => {
    if (phase === "running") {
      input.onDisposition?.("started");
      input.beforePrompt?.(root);
      input.onTurnStart?.();
    } else input.onDisposition?.("queued");
    ready(input.signal);
    await wait;
  });
  const pending = host.runAutomationOnce({ id: job, updatedAt, testRun: true, sessionId: id });
  const signal = await started;
  try {
    const [run] = host.automationHistory(job);
    expect(run.status).toBe(phase);
    const update = { ...request, id: job, expectedUpdatedAt: updatedAt, target: { kind: "independent" as const } };
    for (const expected of [null, "previous"]) {
      await expect(host.saveAutomation({ ...update, expectedActiveRunId: expected }))
        .resolves.toEqual({ ok: false, reason: "runChanged" });
      await expect(host.setAutomationEnabled(job, false, updatedAt, expected)).rejects.toThrow();
      expect(() => host.deleteAutomation(job, updatedAt, expected)).toThrow();
      expect(signal.aborted).toBe(false);
      expect(host.listAutomations()[0]).toMatchObject({ enabled: true, updatedAt, targetSessionId: id });
    }
    expect(host.deleteAutomation(job, updatedAt, run.id)).toBe(true);
    expect(signal.aborted).toBe(true);
  } finally {
    release();
    await pending;
  }
});

it("禁止编辑器以无效在途标识发起新建，空闲时允许显式空值更新", async () => {
  expect(await host.saveAutomation({ ...request, expectedActiveRunId: null })).toEqual({ ok: false, reason: "invalid" });
  const saved = await host.saveAutomation(request);
  if (!saved.ok) throw new Error(saved.reason);
  const { id: job, updatedAt } = saved.definition;
  await expect(host.setAutomationEnabled(job, false, undefined, null)).rejects.toThrow();
  await expect(host.setAutomationEnabled(job, false, updatedAt, "")).rejects.toThrow();
  const next = await host.setAutomationEnabled(job, false, updatedAt, null);
  expect(next.enabled).toBe(false);
  expect(host.deleteAutomation(job, next.updatedAt, null)).toBe(true);
});

it("试运行及绑定前核对用户看过的工作区，目标不一致时不创建运行，不改变定义", async () => {
  const original = await host.saveAutomation({
    ...request, candidate: { ...request.candidate, trigger: { kind: "manual", expression: "Manual" } },
    target: { kind: "choose" },
  });
  if (!original.ok) throw new Error(original.reason);
  const { id: job, updatedAt } = original.definition;
  const destination = host.getAutomationTarget(id);
  expect(destination).toMatchObject({ sessionId: id, workspaceRoot: root, createdAt: getSession(id)?.createdAt });
  const once = { id: job, sessionId: id, updatedAt, testRun: true as const };
  const edit = { ...request, id: job, expectedUpdatedAt: updatedAt };
  for (const patch of [
    { sessionId: "other" }, { createdAt: destination.createdAt + 1 }, { workspaceId: "older" },
    { workspaceRoot: path.dirname(root) }, { routeId: "other" }, { taskId: "other" },
  ]) {
    const expectedTarget = { ...destination, ...patch };
    expect(await host.saveAutomation({ ...edit, expectedTarget })).toMatchObject({ ok: false, reason: "target" });
    expect(await host.runAutomationOnce({ ...once, expectedTarget })).toEqual({ status: "failed" });
  }
  expect(send).not.toHaveBeenCalled();
  expect(host.automationHistory(job)).toEqual([]);
  expect(host.listAutomations()[0]?.targetSessionId).toBeUndefined();
  expect(await host.runAutomationOnce({ ...once, expectedTarget: destination })).toEqual({ status: "completed" });
  expect(await host.saveAutomation({ ...edit, expectedTarget: destination })).toMatchObject({ ok: true });
});

it("预算写入前按当前定义、会话身份和可用状态复核来源", async () => {
  const result = await host.saveAutomation(request);
  if (!result.ok) throw new Error(result.reason);
  const { id: job, createdAt, updatedAt } = result.definition;
  const expected = { id: job, createdAt, updatedAt, targetSessionId: id };
  const session = { id, createdAt: getSession(id)!.createdAt };
  const target = { kind: "session" as const, id };
  expect(host.matchesBudget({ ...expected, session }, target)).toBe(true);
  expect(host.matchesBudget(expected, target)).toBe(false);
  expect(host.matchesBudget({ ...expected, session: { id, createdAt: session.createdAt + 1 } }, target)).toBe(false);
  expect(host.matchesBudget({ ...expected, session }, { kind: "background" })).toBe(false);
  expect(host.matchesBudget(expected, { kind: "automation", id: job })).toBe(true);
  const other = createSession({ workspaceRoot: root }).id;
  const rebound = await host.saveAutomation({ ...request, id: job, expectedUpdatedAt: updatedAt,
    target: { kind: "session", sessionId: other } });
  expect(rebound.ok).toBe(true);
  expect(host.matchesBudget({ ...expected, session }, target)).toBe(false);
  if (!rebound.ok) throw new Error(rebound.reason);
  const current = { ...expected, updatedAt: rebound.definition.updatedAt, targetSessionId: other };
  expect(host.matchesBudget({ ...current, session }, target)).toBe(false);
  const bound = { ...current, session: { id: other, createdAt: getSession(other)!.createdAt } };
  expect(host.matchesBudget(bound, { kind: "session", id: other })).toBe(true);
  archiveSession(other, true);
  expect(host.matchesBudget(bound, { kind: "session", id: other })).toBe(false);
  expect(send).not.toHaveBeenCalled();
});
