import { describe, expect, it } from "vitest";
import { BudgetError, createBudgetService } from "../src";
import { automation, background, disabled, free, hard, price, remind, second, session, setup, Store, usage } from "./fixture";

describe("多范围准入", () => {
  it("交叉请求不持有其他范围，无交集的调用可以立即开始", async () => {
    const { service, configure, start, storage } = setup();
    for (const scope of [automation, session, background]) configure(scope, { ...hard, stopAt: 1 });
    const held = await start([automation]);
    const waiting = start([session, automation, session]);
    const independent = await start([background, session]);
    expect(storage.data.pending).toHaveLength(2);
    expect(storage.data.pending[1].scopes).toEqual([background, session]);
    await held.finish(usage);
    expect(service.view(automation).pending).toBe(0);
    await independent.finish(usage);
    const next = await waiting;
    expect(storage.data.pending[0].scopes).toEqual([session, automation]);
    await next.finish(usage);
    expect(service.view(automation)).toMatchObject({ amount: "0.004", priced: 2, revision: 5 });
    expect(service.view(session)).toMatchObject({ amount: "0.004", priced: 2, revision: 5 });
    expect(service.view(background)).toMatchObject({ amount: "0.002", priced: 1, revision: 3 });
    expect(service.busy()).toBe(false);
  });

  it("排队重核先到先得，任一范围阻止时其余范围没有半笔预留", async () => {
    const { start, service, configure, storage } = setup();
    configure();
    configure(automation);
    const a = await start();
    const b = start();
    const rejected = expect(start([automation, session])).rejects.toMatchObject({ reason: "limit" });
    expect(service.busy()).toBe(true);
    await a.finish(usage);
    await (await b).finish(usage);
    await rejected;
    expect(service.view(automation)).toMatchObject({ revision: 1, pending: 0, amount: "0" });
    expect(storage.writes).toBe(6);
  });

  it("无交集的范围完成时不唤醒别的排队者", async () => {
    const { start, configure, storage } = setup();
    configure();
    configure(automation);
    const held = await start();
    const queued = start();
    const other = await start([automation]);
    const before = storage.reads;
    await other.cancel();
    const reads = storage.reads - before;
    await held.cancel();
    await (await queued).cancel();
    expect(reads).toBe(1);
  });

  it("等待期间不保留旧决定，解除范围后立即重判剩余限制", async () => {
    const { service, configure, start } = setup();
    configure();
    configure(automation, remind);
    const active = await start();
    const waiting = start([session, automation]);
    configure(session, disabled);
    const secondCall = await waiting;
    expect(service.view(session).pending).toBe(1);
    await secondCall.finish(usage);
    await active.finish(usage);
    expect(service.view(session)).toMatchObject({ amount: "0.002", policy: disabled });
    expect(service.view(automation)).toMatchObject({ amount: "0.002" });
  });

  it("开启停止后须等待已发出的所有可能付费调用，明确免费可以同时通行", async () => {
    const { service, configure, start } = setup();
    configure(session, remind);
    const a = await start();
    const b = await start();
    configure();
    const waiting = expect(start()).rejects.toMatchObject({ reason: "limit" });
    const gratis = await start([session], free);
    expect(service.view(session).pending).toBe(3);
    await a.finish(usage);
    expect(service.view(session).pending).toBe(2);
    await b.finish(usage);
    await waiting;
    await gratis.finish();
    expect(service.view(session)).toMatchObject({ amount: "0.004", priced: 3, pending: 0 });
  });

  it("排队前和排队时取消不占修订也不落未知，取得准入后取消只释放一次", async () => {
    const { service, configure, start, storage } = setup();
    configure();
    const a = await start();
    const gate = service.gate([session], price);
    const ctrl = new AbortController();
    const waiting = gate.begin(ctrl.signal);
    ctrl.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    await expect(gate.begin(ctrl.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(storage.writes).toBe(2);
    const b = start();
    await Promise.all([a.cancel(), a.finish(usage), a.cancel()]);
    const payable = await b;
    await Promise.all([payable.finish(usage), payable.cancel(), payable.finish()]);
    expect(service.view(session)).toMatchObject({ amount: "0.002", priced: 1, pending: 0, unknown: 0, revision: 5 });
    expect(service.busy()).toBe(false);
  });

  it("只允许在途时调整阈值，禁止重开或确认", async () => {
    const { service, configure, start } = setup();
    configure();
    const live = await start();
    for (const action of ["acknowledge", "reset"] as const) {
      expect(() => service.update(session, { expectedRevision: 2, policy: hard, action })).toThrow(new BudgetError("busy"));
    }
    expect(() => service.recover()).toThrow(new BudgetError("busy"));
    expect(configure(session, remind).revision).toBe(3);
    await live.finish(usage);
  });

  it("新实例不等待未知进程的锁，独占恢复一批请求只落一次，缺口不自动确认", async () => {
    const first = setup();
    first.configure(session, remind);
    first.configure(automation);
    await first.start([session, automation]);
    await first.start();
    const { service, start, storage } = setup(first.storage);
    await expect(start([automation])).rejects.toMatchObject({ reason: "busy" });
    expect(service.busy()).toBe(false);
    service.recover();
    service.recover();
    expect(storage.writes).toBe(5);
    expect(service.view(session)).toMatchObject({ unknown: 2, pending: 0, revision: 4 });
    expect(service.view(automation)).toMatchObject({ unknown: 1, pending: 0, blocked: "unknown", revision: 3 });
  });

  it("关闭立即拒绝排队，只清理本服务拥有的请求，不重复处理迟到回执", async () => {
    const first = setup();
    first.configure(second);
    await first.start([second]);
    const { service, start, storage, configure } = setup(first.storage);
    configure();
    const firstCall = await start();
    const gate = service.gate([session], price);
    const rejected = expect(gate.begin()).rejects.toMatchObject({ reason: "disabled" });
    await service.dispose();
    await service.dispose();
    await rejected;
    await firstCall.finish(usage);
    expect(service.busy()).toBe(false);
    await expect(gate.begin()).rejects.toMatchObject({ reason: "disabled" });
    expect(storage.data.pending.map(p => p.scopes)).toEqual([[second]]);
    expect(storage.data.accounts[1]).toMatchObject({ unknown: 1, priced: 0 });
  });

  it("刚落盘就被关闭时不交付迟到回执，未交付的请求不记为未知", async () => {
    const { service, start, storage, configure } = setup();
    configure(session, remind);
    await start();
    const late = service.gate([session], price).begin();
    expect(storage.data.pending).toHaveLength(2);
    await service.dispose();
    await expect(late).rejects.toMatchObject({ reason: "disabled" });
    expect(storage.data.accounts[0]).toMatchObject({ priced: 0, unknown: 1, revision: 4 });
    expect(storage.data.pending).toEqual([]);
  });

  it("前置监听阻止事件传播时也及时取消排队，不等待持有人", async () => {
    const { service, configure, start } = setup();
    configure();
    const held = await start();
    const controller = new AbortController();
    controller.signal.addEventListener("abort", event => event.stopImmediatePropagation());
    const pending = service.gate([session], price).begin(controller.signal).catch(error => error);
    controller.abort(new Error("private"));
    const result = await Promise.race([pending, new Promise(resolve => setImmediate(resolve, "still waiting"))]);
    await held.cancel();
    expect(result).toMatchObject({ name: "AbortError" });
    expect(result.message).not.toContain("private");
  });

  it("同步通知中撤销时清理刚写入的预留", async () => {
    const storage = new Store();
    const controller = new AbortController();
    const service = createBudgetService({ storage, now: () => 1, changed() {
      if (storage.data.pending.length) controller.abort();
    } });
    service.update(session, { expectedRevision: 0, policy: hard });
    await expect(service.gate([session], price).begin(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(service.view(session)).toMatchObject({ unknown: 0, priced: 0, pending: 0 });
    expect(service.busy()).toBe(false);
  });
});

describe("原子写失败", () => {
  it.each(["write", "after", "read"] as const)("准入 %s 失败不放行且不透传原因", async fail => {
    const { service, start, storage, configure } = setup();
    configure();
    storage.fail = fail;
    await expect(start()).rejects.toThrow(new BudgetError("storage"));
    expect(service.busy()).toBe(false);
    storage.fail = undefined;
    service.recover();
    expect(service.view(session).unknown).toBe(fail === "after" ? 1 : 0);
  });

  it.each(["write", "after", "read"] as const)("收尾 %s 失败不留本地锁，禁止继续花费受影响范围", async fail => {
    const { service, start, storage, configure } = setup();
    configure();
    configure(automation);
    const receipt = await start([session, automation]);
    const rejected = expect(start()).rejects.toMatchObject({ reason: "storage" });
    storage.fail = fail;
    await expect(receipt.finish(usage)).rejects.toThrow(new BudgetError("storage"));
    await rejected;
    expect(service.busy()).toBe(false);
    storage.fail = undefined;
    await expect(start([automation])).rejects.toMatchObject({ reason: "storage" });
    const next = setup(storage);
    next.service.recover();
    expect(next.service.view(session)).toMatchObject(fail === "after" ? { amount: "0.002", priced: 1 } : { unknown: 1 });
  });

  it("缺少原始请求证据时收尾失败，不把未知请求计入别的账户", async () => {
    const { service, start, storage, configure } = setup();
    configure();
    const receipt = await start();
    storage.data.pending[0].price = free;
    await expect(receipt.finish(usage)).rejects.toThrow(new BudgetError("storage"));
    expect(service.busy()).toBe(false);
    expect(storage.writes).toBe(2);
  });

  it("损坏账本与时钟失败拒绝改写，接近版本上限时保留收尾空间", async () => {
    const { service, start, storage, configure, setTime } = setup();
    setTime(-1);
    expect(() => configure()).toThrow(new BudgetError("storage"));
    setTime(0);
    configure();
    storage.data.revision = Number.MAX_SAFE_INTEGER - 1;
    await expect(start()).rejects.toThrow(new BudgetError("storage"));
    storage.data.revision--;
    const receipt = await start();
    expect(() => configure(second)).toThrow(new BudgetError("storage"));
    await receipt.cancel();
    expect(storage.data.revision).toBe(Number.MAX_SAFE_INTEGER);
    storage.data.accounts[0].amount = "-1";
    expect(() => service.view(session)).toThrow(new BudgetError("storage"));
    expect(storage.writes).toBe(3);
  });

  it("通知异常与污染通知副本不影响记账", async () => {
    const service = createBudgetService({ storage: new Store(), now: () => 0, changed(scope) {
      scope.id = "other";
      throw new Error("private");
    } });
    service.update(session, { expectedRevision: 0, policy: hard });
    const receipt = await service.gate([session], price).begin();
    await receipt!.finish(usage);
    expect(service.view(session)).toMatchObject({ amount: "0.002", pending: 0, priced: 1 });
  });

  it("关停持久化失败也能退出，待确认请求留到重启恢复", async () => {
    const { service, storage, start, configure } = setup();
    configure();
    const first = await start();
    const queued = expect(start()).rejects.toMatchObject({ reason: "disabled" });
    storage.fail = "write";
    await expect(service.dispose()).rejects.toThrow(new BudgetError("storage"));
    await queued;
    expect(service.busy()).toBe(false);
    storage.fail = undefined;
    await first.finish(usage);
    const next = setup(storage);
    next.service.recover();
    expect(next.service.view(session)).toMatchObject({ unknown: 1, pending: 0, priced: 0 });
  });
});
