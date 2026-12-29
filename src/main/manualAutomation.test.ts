import { describe, expect, it, vi } from "vitest";
import { parseStoredCandidate, type AutomationDefinition } from "@innocenceharness/harness-automation";
import type { ChatAutomationStartedEvent, ChatMessage } from "../shared/ipc";
import { createManualAutomation } from "./manualAutomation";

const request = { id: "job", sessionId: "chat", updatedAt: 1 };
const target = { sessionId: "chat", taskId: "", routeId: "main", messageId: "reply", text: "Review changes" };
const legacy: AutomationDefinition = {
  id: "job", enabled: true, name: "Review", createdAt: 1, updatedAt: 1,
  candidate: {
    trigger: { kind: "schedule", expression: "Every day" },
    reviewSummary: "Review changes", constraints: [], actions: [{ kind: "review", command: "Review changes" }],
  },
};

function setup(definition = legacy) {
  const messages: ChatMessage[] = [];
  const session = { messages, workspaceRoot: "root", aux: false };
  const route = { taskId: "task", routeId: "work", sessionId: "chat", workspaceRoot: "worktree" };
  const binding = vi.fn<() => { taskId: string; routeId: string } | undefined>(() => undefined);
  const trigger = vi.fn().mockResolvedValue({ status: "completed" });
  const getRoute = vi.fn(() => route);
  const fallbackRoot = vi.fn(() => "default");
  const read = vi.fn(() => session);
  const publish = vi.fn(({ index, prompt, assistant }: ChatAutomationStartedEvent) =>
    messages.splice(index, 0, prompt, assistant));
  const manual = createManualAutomation({
    service: () => ({ list: () => [definition], trigger }),
    session: read,
    binding, getRoute, publish, fallbackRoot,
  });
  return { manual, trigger, read, session, route, binding, getRoute, publish, messages, fallbackRoot };
}

describe("手动运行旧自动化", () => {
  it.each([
    { kind: "schedule", expression: "Every minute", everyMs: 60_000 },
    { kind: "idle", expression: "Idle", idleForMs: 60_000 },
  ] as const)("显式确认后可按当前版本试运行已绑定的 $kind 定义", async (schedule) => {
    const definition = { ...legacy, targetSessionId: "chat", candidate: { ...legacy.candidate, trigger: schedule } };
    const { manual, trigger } = setup(definition);
    await expect(manual.run(request)).resolves.toEqual({ status: "failed" });
    expect(trigger).not.toHaveBeenCalled();
    await expect(manual.run({ ...request, testRun: true })).resolves.toEqual({ status: "completed" });
    expect(trigger).toHaveBeenCalledExactlyOnceWith("job", {
      sessionId: "chat", routeId: "main", trigger: "manual", runOnce: true, expectedUpdatedAt: 1,
    });
  });

  it("试运行不能覆盖额度、接管其他绑定、伪造调度来源或使用过期定义", async () => {
    const confirmed = { ...request, testRun: true as const };
    for (const definition of [
      { ...legacy, runCount: 3, maxRuns: 2 }, { ...legacy, targetSessionId: "other" },
      { ...legacy, updatedAt: 2 }, { ...legacy, enabled: false },
    ]) {
      const { manual, trigger } = setup(definition);
      await expect(manual.run(confirmed)).resolves.toEqual({ status: "failed" });
      expect(trigger).not.toHaveBeenCalled();
    }
    const { manual, trigger } = setup();
    await expect(manual.run(Object.create(confirmed))).resolves.toEqual({ status: "failed" });
    for (const patch of [{ testRun: false }, { testRun: 1 }, { trigger: "idle" }, { routeId: "branch" }, { maxRuns: 3 }]) {
      await expect(manual.run({ ...confirmed, ...patch } as typeof confirmed)).resolves.toEqual({ status: "failed" });
    }
    expect(trigger).not.toHaveBeenCalled();
  });

  it.each(["schedule", "idle", "manual"] as const)("仅向明确选择的会话触发一次 %s，不改写旧定义", async (kind) => {
    const definition = { ...legacy, candidate: parseStoredCandidate({ ...legacy.candidate, trigger: { kind, expression: "old" } })! };
    const { manual, trigger } = setup(definition);
    await expect(manual.run(request)).resolves.toEqual({ status: "completed" });
    expect(trigger).toHaveBeenCalledExactlyOnceWith("job", {
      sessionId: "chat", routeId: "main", trigger: "manual", runOnce: true,
    });
    expect(definition).not.toHaveProperty("targetSessionId");
    expect(definition.candidate.trigger).toEqual({ kind, expression: "old" });
  });

  it("拒绝失效、停用、已修改、目标不匹配和伪造的请求", async () => {
    for (const item of [
      { ...legacy, updatedAt: 2 }, { ...legacy, enabled: false }, { ...legacy, targetSessionId: "other" },
      { ...legacy, targetSessionId: "" }, { ...legacy, id: "gone" },
      { ...legacy, candidate: { ...legacy.candidate, trigger: { kind: "schedule" as const, everyMs: 60000, expression: "new" } } },
    ]) {
      const { manual, trigger } = setup(item);
      await expect(manual.run(request)).resolves.toEqual({ status: "failed" });
      expect(trigger).not.toHaveBeenCalled();
    }
    const { manual, trigger, read, session } = setup();
    for (const invalid of [{ sessionId: "" }, { sessionId: " chat " }, { routeId: "other" }, { taskId: "other" }]) {
      await expect(manual.run({ ...request, ...invalid })).resolves.toEqual({ status: "failed" });
    }
    read.mockImplementationOnce(() => { throw new Error("private"); });
    await expect(manual.run(request)).resolves.toEqual({ status: "failed" });
    session.aux = true;
    await expect(manual.run(request)).resolves.toEqual({ status: "failed" });
    expect(trigger).not.toHaveBeenCalled();
  });

  it("不根据空回执或是否产出推断完成，不泄漏错误", async () => {
    const { manual, trigger } = setup({ ...legacy, targetSessionId: "chat" });
    trigger.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ productive: true })
      .mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce({ status: "cancelled" });
    for (const status of ["failed", "failed", "failed", "cancelled"]) {
      await expect(manual.run(request)).resolves.toEqual({ status });
    }
  });

  it("循环结束后的自动停用须经持久化状态确认", async () => {
    const task = { ...legacy, loop: { loopFile: "checklist.md" } };
    const { manual, trigger } = setup(task);
    await expect(manual.run(request)).resolves.toEqual({ status: "completed" });
    trigger.mockImplementationOnce(async () => {
      task.enabled = false;
      task.updatedAt = 2;
      return { status: "completed" };
    });
    await expect(manual.run(request)).resolves.toEqual({ status: "completed", disabledAt: 2 });
  });

  it("已出队的恢复消息先发布，后到的自动化在恢复轮之后插入", () => {
    const { manual, messages } = setup();
    const queued = manual.prepare(target);
    messages.push({ id: "restored", createdAt: 1, role: "user", parts: [] },
      { id: "previous", createdAt: 1, role: "assistant", parts: [] });
    manual.inserted(target.sessionId, 0);
    const later = manual.prepare({ ...target, messageId: "later" });
    queued.start();
    later.start();
    expect(messages.map((item) => item.id)).toEqual(["restored", "previous", "reply_prompt", "reply", "later_prompt", "later"]);
  });

  it("排队不写消息，开始时按预留顺序插入，取消和重复通知不追加", () => {
    const { manual, messages, publish } = setup();
    const first = manual.prepare(target);
    const dropped = manual.prepare({ ...target, messageId: "dropped" });
    const next = manual.prepare({ ...target, messageId: "second" });
    expect(messages).toEqual([]);
    messages.push({ id: "later", createdAt: 2, role: "user", parts: [] });
    dropped.dispose();
    first.validate();
    first.start();
    first.start();
    first.dispose();
    next.start();
    next.dispose();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant", "user"]);
    expect(messages[1]).toMatchObject({ id: "reply", streaming: true });
    expect(messages[3]).toMatchObject({ id: "second", streaming: true });
    expect(messages[4]?.id).toBe("later");
    expect(() => dropped.validate()).toThrow();
  });

  it("排队期间绑定新增、路由失效、工作区变更均拒绝执行", () => {
    const { manual, binding, getRoute, route, publish } = setup();
    const plain = manual.prepare(target);
    binding.mockReturnValue(route);
    expect(() => plain.validate()).toThrow();
    plain.dispose();
    const bound = manual.prepare({ ...target, taskId: route.taskId, routeId: route.routeId });
    bound.validate();
    getRoute.mockReturnValueOnce({ ...route, sessionId: "other" });
    expect(() => bound.validate()).toThrow();
    route.workspaceRoot = "other";
    expect(() => bound.start()).toThrow();
    bound.dispose();
    expect(publish).not.toHaveBeenCalled();
  });

  it("排队期间默认工作区变更仅阻止实际依赖该目录的请求", () => {
    const { manual, session, fallbackRoot } = setup();
    const fixed = manual.prepare(target);
    fallbackRoot.mockReturnValue("next");
    fixed.validate();
    expect(() => fixed.validate("unexpected")).toThrow();
    fixed.dispose();
    session.workspaceRoot = "";
    const inferred = manual.prepare(target);
    expect(fallbackRoot).toHaveBeenCalledWith(target.sessionId);
    fallbackRoot.mockReturnValue("moved");
    expect(() => inferred.validate()).toThrow();
    inferred.dispose();
  });

  it.each([true, false])("前台引导被消费 %s 时，手动任务排在实际消费的输入之后", (consumed) => {
    const { manual, messages } = setup();
    const first = manual.prepare(target);
    messages.push({ id: "human", createdAt: 1, role: "user", parts: [] });
    const promote = manual.steered("chat");
    const second = manual.prepare({ ...target, messageId: "second" });
    if (!consumed) {
      promote();
      messages.push({ id: "later", createdAt: 1, role: "assistant", parts: [] });
    }
    first.start();
    second.start();
    const order = messages.map((m) => m.id).filter((id) => !id.endsWith("_prompt"));
    expect(order).toEqual(consumed ? ["human", "reply", "second"] : ["reply", "second", "human", "later"]);
    first.dispose();
    second.dispose();
  });
});


it("撤回尚未投递的消息不会改变其前方手动任务的位置，后方等待项跟随前移", () => {
  const { manual, messages } = setup();
  const first = manual.prepare(target);
  messages.push({ id: "kept", createdAt: 1, role: "user", parts: [] });
  messages.push({ id: "queued", createdAt: 2, role: "user", parts: [] });
  messages.push({ id: "pending", createdAt: 3, role: "assistant", parts: [] });
  const later = manual.prepare({ ...target, messageId: "later" });
  messages.splice(1, 2);
  manual.withdrawn("other", [0]);
  manual.withdrawn("chat", [1, 2]);
  first.start();
  later.start();
  expect(messages.map((m) => m.id)).toEqual(["reply_prompt", "reply", "kept", "later_prompt", "later"]);
});
