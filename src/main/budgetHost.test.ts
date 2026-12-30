import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyBudgetLedger, type BudgetStorage, type ModelCallGate } from "@innocenceharness/harness-budget";
import { DEFAULT_SETTINGS, type HarnessSettings, type RuntimeSendRequest } from "@innocenceharness/harness-electron";
import type { BudgetChange, BudgetTarget } from "../shared/budgetIpc";
import { createBudgetHost, type BudgetHost } from "./budgetHost";

let host: BudgetHost, settings: HarnessSettings, source: BudgetStorage, epoch: number, closing: boolean;
const changed = vi.fn<(event: BudgetChange) => void>();
const user = { kind: "session", id: "s1" } as const;
const auto = { kind: "automation", id: "one" } as const;
const work = { kind: "background" } as const;
const prompt = (sessionId = "s1"): RuntimeSendRequest => ({
  sessionId, taskId: "", routeId: "main", text: "private prompt", messageId: "msg",
});
const usage = { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 100 };
const snapshot = (): HarnessSettings => ({
  ...DEFAULT_SETTINGS, activeProfileId: "one", activeModel: "text",
  profiles: [{
    id: "one", name: "Model service", enabled: true, kind: "openai", apiKey: "private-key", baseURL: "",
    models: [{ id: "text", name: "Fixture", source: "manual", priceInput: 2, priceCachedInput: 1, priceOutput: 4 }],
  }],
});

function build() {
  return createBudgetHost({
    storage: () => source, changed, settings: () => settings, closing: () => closing,
    sessionCreatedAt: (id) => id === "s1" ? epoch : id === "s2" ? 20 : undefined,
    automationCreatedAt: (id) => id === "one" ? 30 : undefined,
    matchesAutomation: (check) => check.updatedAt === 32,
  });
}
function view(target: BudgetTarget = user) {
  const result = host.get(target);
  if (!result.ok) throw new Error(result.reason);
  return result.budget;
}
function configure(target: BudgetTarget, stopAt: number | null, warnAt: number | null = null) {
  const input = { target, policy: { stopAt, warnAt }, expectedRevision: view(target).revision };
  const result = host.update(input);
  if (!result.ok) throw new Error(result.reason);
}
async function charge(gate: ModelCallGate) {
  const lease = await gate.begin();
  await lease?.finish(usage);
}

beforeEach(() => {
  changed.mockReset();
  closing = false;
  let ledger = emptyBudgetLedger();
  epoch = 10;
  source = {
    read: () => structuredClone(ledger),
    write: (previous, next) => {
      if (previous.revision !== ledger.revision) throw new Error("stale");
      ledger = structuredClone(next);
    },
  };
  settings = snapshot();
  host = build();
});
afterEach(async () => { await host.dispose(); });

it("未配置时不写入，模型单价快照固定于实际请求，任务和会话分别停在各自阈值", async () => {
  const request = host.bind(prompt(), { automationId: "one" });
  await request.runInScope!(async () => charge(host.gate(settings)));
  expect(source.read()).toEqual(emptyBudgetLedger());
  configure(user, 0.01);
  configure(auto, 0.002, 0.001);
  const first = await request.runInScope!(async () => host.gate(settings));
  settings.profiles[0]!.models[0]!.priceOutput = 24;
  await charge(first);
  expect(view()).toMatchObject({ amount: "0.002", priced: 1 });
  expect(view(auto)).toMatchObject({ amount: "0.002", warned: true, blocked: "limit" });
  expect(() => host.checkRun("one", 30, "s1")).toThrow();
  expect(() => host.checkRun("one", 30, "s1")).toThrow();
  await expect(request.runInScope!(async () => charge(host.gate(settings)))).rejects.toThrow();
  expect(changed.mock.calls.filter(([event]) => event.event === "blocked")).toEqual([
    [{ target: auto, event: "blocked", reason: "limit", source: { ...auto, sessionId: "s1", started: false } }],
    [{ target: auto, event: "blocked", reason: "limit", source: { ...auto, sessionId: "s1", started: true } }],
  ]);
  await host.bind(prompt()).runInScope!(async () => charge(host.gate(settings)));
  expect(view()).toMatchObject({ amount: "0.006", priced: 2 });
  expect(view(auto).priced).toBe(1);
  expect(JSON.stringify([source.read(), changed.mock.calls])).not.toContain("private");
});

it("同会话另一路由继承原自动化，后台与另一条排队用户轮不混用", async () => {
  for (const target of [user, auto, work]) configure(target, 1);
  const parent = host.bind(prompt(), { automationId: "one" });
  const child = await parent.runInScope!(async () => {
    await Promise.resolve();
    expect(() => host.bind(prompt("s2"), "teammate")).toThrow();
    return host.bind({ ...prompt(), routeId: "branch", taskId: "task" }, "teammate");
  });
  await child.runInScope!(async () => charge(host.gate(settings)));
  await host.bind(prompt(), "background").runInScope!(async () => charge(host.gate(settings)));
  await host.bind(prompt()).runInScope!(async () => charge(host.gate(settings)));
  expect(view().priced).toBe(3);
  expect(view(auto).priced).toBe(1);
  expect(view(work).priced).toBe(1);
  expect(() => host.bind(prompt(), "teammate")).toThrow();
  await expect(host.gate(settings).begin()).rejects.toThrow();
});

it("身份只能通过存在的对象解析，接口拒绝伪造已用金额和账户时间，旧版确认不生效", () => {
  const input = { target: user, expectedRevision: 0, policy: { stopAt: 2, warnAt: null } };
  expect(host.get({ kind: "session", id: "other" })).toEqual({ ok: false, reason: "missing" });
  expect(host.update({ ...input, amount: "0" } as typeof input)).toEqual({ ok: false, reason: "invalid" });
  expect(host.update({ ...input, target: { ...user, createdAt: 10 } as typeof user }).ok).toBe(false);
  expect(host.update(input).ok).toBe(true);
  expect(host.update(input)).toEqual({ ok: false, reason: "stale" });
  epoch++;
  expect(view().revision).toBe(0);
  expect(view().policy.stopAt).toBeNull();
});

it("已启用时，未结清的请求阻止迁移，未提交的迁移可退回，提交后等重启", async () => {
  configure(user, 0.01);
  const request = host.bind(prompt());
  const gate = await request.runInScope!(async () => host.gate(settings));
  const receipt = await gate.begin();
  const moving = vi.fn(async () => ({ ok: true }));
  expect((await host.migrate(moving)).ok).toBe(false);
  expect(moving).not.toHaveBeenCalled();
  await receipt!.finish(usage);
  await host.migrate(async () => {
    expect(host.get(user)).toEqual({ ok: false, reason: "disabled" });
    await expect(gate.begin()).rejects.toThrow();
    return { ok: false };
  });
  expect(view().priced).toBe(1);
  expect((await host.migrate(moving)).ok).toBe(true);
  await expect(gate.begin()).rejects.toThrow();
});

it("重叠的账户各自通知其实际拒绝原因", async () => {
  configure(auto, 1);
  const request = host.bind(prompt(), { automationId: "one" });
  const gate = await request.runInScope!(async () => host.gate(settings));
  await (await gate.begin())!.finish();
  configure(user, 0);
  changed.mockClear();
  await expect(gate.begin()).rejects.toThrow();
  expect(changed.mock.calls).toEqual([
    [{ target: user, event: "blocked", reason: "limit", source: { ...auto, sessionId: "s1", started: true } }],
    [{ target: auto, event: "blocked", reason: "unknown", source: { ...auto, sessionId: "s1", started: true } }],
  ]);
});

it("同一共用限额下的不同后台作业各收到真实归属，人工会话没有后台标签", async () => {
  configure(work, 0);
  changed.mockClear();
  for (const id of ["s1", "s2"]) {
    const request = host.bind(prompt(id), "background");
    await expect(request.runInScope!(async () => charge(host.gate(settings)))).rejects.toThrow();
  }
  expect(changed.mock.calls).toEqual(["s1", "s2"].map((sessionId) => [
    { target: work, event: "blocked", reason: "limit", source: { kind: "background", sessionId } },
  ]));
  configure(user, 0);
  changed.mockClear();
  await expect(host.bind(prompt()).runInScope!(async () => charge(host.gate(settings)))).rejects.toThrow();
  expect(changed.mock.calls).toEqual([[{ target: user, event: "blocked", reason: "limit" }]]);
});

it("临时会话替换、预检与队友在实际执行期间受阻均沿用各自来源", async () => {
  configure(auto, 0);
  changed.mockClear();
  for (const sessionId of ["s1", "s2"]) {
    expect(() => host.checkRun("one", 30, sessionId)).toThrow();
    expect(() => host.checkRun("one", 30, sessionId)).toThrow();
  }
  const child = await host.bind(prompt("s2"), { automationId: "one" })
    .runInScope!(async () => host.bind({ ...prompt("s2"), routeId: "child" }, "teammate"));
  await expect(child.runInScope!(async () => charge(host.gate(settings)))).rejects.toThrow();
  expect(changed.mock.calls.map(([event]) => event.source)).toEqual([
    { ...auto, sessionId: "s1", started: false },
    { ...auto, sessionId: "s2", started: false },
    { ...auto, sessionId: "s2", started: true },
  ]);
});

it("同一自动化的周期预检去重，每次用户明确试运行仍收到本次拦截", () => {
  configure(auto, 0);
  changed.mockClear();
  for (const trigger of ["schedule", "schedule", "idle", "manual", "manual"] as const) {
    expect(() => host.checkRun("one", 30, "s1", trigger)).toThrow();
  }
  expect(changed).toHaveBeenCalledTimes(3);
  for (const [notice] of changed.mock.calls) expect(notice).toEqual({
    target: auto, event: "blocked", reason: "limit", source: { ...auto, sessionId: "s1", started: false },
  });
});

it("旧版服务与模型编号的前后空格保留原样，默认关闭时不阻断请求", async () => {
  const profile = settings.profiles[0]!;
  profile.id = settings.activeProfileId = " one ";
  profile.models[0]!.id = settings.activeModel = " text ";
  const gate = await host.bind(prompt()).runInScope!(async () => host.gate(settings));
  expect(await gate.begin()).toBeUndefined();
  configure(user, 1);
  const receipt = await gate.begin();
  expect(source.read().pending[0]?.price).toMatchObject({ providerId: " one ", modelId: " text " });
  await receipt!.finish(usage);
  expect(view().amount).toBe("0.002");
});

it("关停期间释放前一笔不会放行正在等待的调用，不虚记未知费用", async () => {
  configure(user, 1);
  const gate = await host.bind(prompt()).runInScope!(async () => host.gate(settings));
  const first = await gate.begin();
  const waiting = gate.begin();
  closing = true;
  await first!.finish(usage);
  await expect(waiting).rejects.toThrow();
  expect(source.read().pending).toEqual([]);
  expect(source.read().accounts[0]).toMatchObject({ amount: "0.002", priced: 1, unknown: 0 });
});

it("重启后在途记录转为不明，确认缺口只影响后续调用，补价不能抹去旧缺口", async () => {
  configure(user, 10);
  await host.bind(prompt()).runInScope!(async () => host.gate(settings).begin());
  const crashed = host;
  host = build();
  expect(view()).toMatchObject({ unknown: 1, amount: "0", pending: 0, blocked: "unknown" });
  configure(user, 20);
  expect(view().blocked).toBe("unknown");
  const before = view();
  expect(host.update({ target: user, action: "acknowledge", policy: before.policy, expectedRevision: before.revision }).ok).toBe(true);
  expect(view()).toMatchObject({ acknowledged: 1, unknown: 1 });
  await host.bind(prompt()).runInScope!(async () => charge(host.gate(settings)));
  expect(view()).toMatchObject({ amount: "0.002", priced: 1, acknowledged: 1 });
  await crashed.dispose().catch(() => {});
});

it("原有账本不可读取时不按空配置放行，错误仅保留固定类别", async () => {
  source.read = () => { throw new Error("private-data"); };
  expect(host.get(user)).toEqual({ ok: false, reason: "storage" });
  await expect(host.bind(prompt()).runInScope!(async () => charge(host.gate(settings)))).rejects.toThrow("storage");
  expect(JSON.stringify(changed.mock.calls)).not.toContain("private");
});

it("模型已返回但费用结算写入失败时通知实际范围，后续请求不能沿用旧余额", async () => {
  configure(user, 3);
  const gate = await host.bind(prompt()).runInScope!(async () => host.gate(settings));
  const receipt = await gate.begin();
  const publish = source.write;
  source.write = () => { throw new Error("private document"); };
  await expect(receipt!.finish(usage)).rejects.toThrow("storage");
  source.write = publish;
  await expect(gate.begin()).rejects.toThrow("storage");
  expect(changed).toHaveBeenCalledWith({ target: user, event: "blocked", reason: "storage" });
  expect(JSON.stringify(changed.mock.calls)).not.toContain("private");
});

it("预算版本未变化时仍拒绝已改绑的自动化入口，核实后才允许改写会话", () => {
  const input = { target: user, policy: { warnAt: null, stopAt: 1 }, expectedRevision: 0 };
  const origin = { id: "one", createdAt: 30, updatedAt: 31, session: { id: user.id, createdAt: epoch } };
  expect(host.update({ ...input, expectedAutomation: origin })).toEqual({ ok: false, reason: "association" });
  expect(view().revision).toBe(0);
  expect(host.update({ ...input, expectedAutomation: { ...origin, updatedAt: 32 } }).ok).toBe(true);
  expect(view().policy.stopAt).toBe(1);
});
