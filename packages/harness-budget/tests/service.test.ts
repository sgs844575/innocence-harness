import { describe, expect, it } from "vitest";
import { BudgetError, type BudgetPolicy, type BudgetScope } from "../src";
import { disabled, free, hard, price, remind, second, session, setup, usage } from "./fixture";

describe("预算的启用、计价和阈值", () => {
  it("没有账户仍每次核对存储，空恢复、停用与请求均不落盘", async () => {
    const { service, storage, configure } = setup();
    expect(service.view(session)).toEqual({
      scope: session, policy: disabled, revision: 0, since: 0, amount: "0", priced: 0,
      unknown: 0, acknowledged: 0, warned: false, pending: 0,
    });
    service.recover();
    service.check([session], price);
    const gate = service.gate([session], price);
    expect(await gate.begin()).toBeUndefined();
    expect(await gate.begin()).toBeUndefined();
    expect(storage.reads).toBe(5);
    configure(session, disabled);
    await service.dispose();
    expect(storage.writes).toBe(0);
  });

  it("每次准入和结算单独修订，输入扣缓存、输出不重计思考，警告与到限按越线通知", async () => {
    const { service, storage, start, configure, events } = setup();
    expect(configure()).toMatchObject({ revision: 1, since: 7, policy: hard });
    const first = await start();
    expect(service.view(session)).toMatchObject({ revision: 2, amount: "0", pending: 1 });
    await first.finish(usage);
    expect(service.view(session)).toMatchObject({ amount: "0.002", priced: 1, warned: true, revision: 3, pending: 0 });
    await (await start()).finish(usage);
    expect(service.view(session)).toMatchObject({ amount: "0.004", priced: 2, revision: 5, blocked: "limit" });
    expect(storage.data.revision).toBe(5);
    expect(() => service.check([session], price)).toThrow(new BudgetError("limit"));
    await expect(start()).rejects.toMatchObject({ reason: "limit" });
    expect(events.filter(([, kind]) => kind !== "changed")).toEqual([[session, "warning"], [session, "limit"]]);
    const next = setup(storage);
    next.service.recover();
    await expect(next.start()).rejects.toMatchObject({ reason: "limit" });
    expect(next.events).toEqual([]);
    expect(storage.writes).toBe(5);
  });

  it("十进制临界值不设容差，按发起的单价逐笔累计", async () => {
    const { service, start, configure } = setup();
    configure(session, { warnAt: null, stopAt: 0.30000000000000004 });
    const one = { inputTokens: 1_000_000, outputTokens: 0 };
    await (await start([session], { ...price, priceInput: 0.1 })).finish(one);
    await (await start([session], { ...price, priceInput: 0.2 })).finish(one);
    expect(service.view(session).amount).toBe("0.3");
    service.check([session], price);
    await (await start([session], { ...price, priceInput: 4e-17 })).finish(one);
    expect(service.view(session)).toMatchObject({ amount: "0.30000000000000004", blocked: "limit" });
  });

  it("最大与最小有限价格累计不截断，超过停止阈值仅阻止后续请求", async () => {
    const { service, start, configure } = setup();
    configure(session, { warnAt: null, stopAt: Number.MAX_VALUE });
    await (await start([session], { ...price, priceInput: Number.MIN_VALUE })).finish({ inputTokens: 1, outputTokens: 0 });
    const tiny = "0".repeat(329) + "5";
    expect(service.view(session).amount).toBe("0." + tiny);
    await (await start([session], { ...price, priceInput: Number.MAX_VALUE })).finish({ inputTokens: 1_000_000, outputTokens: 0 });
    expect(service.view(session)).toMatchObject({ amount: "17976931348623157" + "0".repeat(292) + "." + tiny, blocked: "limit" });
  });

  it("排队使用归属和价格的独立快照，读取和更新结果不可回写账本", async () => {
    const { service, storage } = setup();
    const s = { ...session };
    const p = { ...price };
    const policy = { ...hard };
    const gate = service.gate([s, s], p);
    const result = service.update(s, { expectedRevision: 0, policy });
    policy.stopAt = null;
    p.priceInput = 100;
    s.id = "other";
    result.scope.id = "other";
    result.policy.stopAt = null;
    const receipt = await gate.begin();
    expect(storage.data.pending[0]).toMatchObject({ scopes: [session], price });
    await receipt!.finish(usage);
    const view = service.view(session);
    view.scope.id = "other";
    view.policy.stopAt = null;
    expect(service.view(session)).toMatchObject({ amount: "0.002", policy: hard });
    expect(service.view(second).revision).toBe(0);
  });

  it("未设置用到的单价时仅提醒允许发出，硬限制要求完整报价，补价后恢复", async () => {
    const { service, start, storage, configure } = setup();
    const incomplete = { ...price, priceCachedInput: undefined };
    configure(session, remind);
    const first = await start([session], incomplete);
    expect(storage.data.pending[0].price).not.toHaveProperty("priceCachedInput");
    await first.finish({ inputTokens: 1000, outputTokens: 0 });
    await (await start([session], incomplete)).finish(usage);
    expect(service.view(session)).toMatchObject({ amount: "0.002", priced: 1, unknown: 1 });
    service.update(session, { expectedRevision: 5, policy: hard, action: "acknowledge" });
    expect(() => service.check([session], incomplete)).toThrow(new BudgetError("price"));
    await expect(start([session], incomplete)).rejects.toMatchObject({ reason: "price" });
    await (await start()).finish(usage);
    expect(service.view(session)).toMatchObject({ amount: "0.004", unknown: 1, acknowledged: 1 });
  });

  it("停止为零时仅三项显式零价通行，即使缺用量也能确认免费", async () => {
    const { service, start, configure } = setup();
    configure(session, { warnAt: null, stopAt: 0 });
    await expect(start()).rejects.toMatchObject({ reason: "limit" });
    await expect(start([session], { ...free, priceInput: undefined })).rejects.toBeInstanceOf(BudgetError);
    service.check([session], free);
    await (await start([session], free)).finish();
    expect(service.view(session)).toMatchObject({ amount: "0", priced: 1, unknown: 0, blocked: "limit" });
  });

  it.each([
    undefined, {}, { totalTokens: 3 }, { inputTokens: 1 }, { outputTokens: 1 }, { ...usage, cachedInputTokens: 1001 },
    { ...usage, cachedInputTokens: -1 }, { ...usage, outputTokens: 2.5 }, { ...usage, inputTokens: NaN },
    { ...usage, reasoningTokens: 101 }, { ...usage, inputTokens: Number.MAX_SAFE_INTEGER + 1 },
    { ...usage, totalTokens: -1 },
  ])("缺报和不可信用量不收费也不自动放行 %j", async input => {
    const { service, start, configure } = setup();
    configure();
    await (await start()).finish(input);
    expect(service.view(session)).toMatchObject({ amount: "0", priced: 0, unknown: 1, blocked: "unknown" });
    await expect(start()).rejects.toMatchObject({ reason: "unknown" });
  });

  it("停用和确认只改变未来决定，保留既有覆盖缺口与累计", async () => {
    const { service, start, configure, events } = setup();
    configure();
    await (await start()).finish(usage);
    await (await start()).finish();
    expect(events.filter(([, kind]) => kind === "unknown")).toHaveLength(1);
    expect(configure(session, disabled)).toMatchObject({ amount: "0.002", unknown: 1, warned: false });
    expect(await service.gate([session], price).begin()).toBeUndefined();
    const { revision } = configure();
    await expect(start()).rejects.toMatchObject({ reason: "unknown" });
    expect(() => service.update(session, { expectedRevision: revision - 1, policy: hard, action: "acknowledge" }))
      .toThrow(new BudgetError("stale"));
    const confirmed = service.update(session, { expectedRevision: revision, policy: hard, action: "acknowledge" });
    expect(confirmed).toMatchObject({ amount: "0.002", unknown: 1, acknowledged: 1, priced: 1 });
    await (await start()).finish();
    expect(service.view(session)).toMatchObject({ unknown: 2, acknowledged: 1, blocked: "unknown" });
  });

  it("只改停止阈值不重复警告，每个新提醒阈值分别越线", async () => {
    const { configure, start, events } = setup();
    configure();
    await (await start()).finish(usage);
    configure(session, { ...hard, stopAt: 1 });
    configure(session, { warnAt: 0.004, stopAt: 1 });
    await (await start()).finish(usage);
    await (await start()).finish(usage);
    expect(events.filter(([, kind]) => kind === "warning")).toHaveLength(2);
  });

  it("显式重开仅保留同一范围最近十二个旧周期，不依赖时钟单调性", async () => {
    const { service, storage, start, setTime, configure } = setup();
    configure(second);
    service.update(second, { expectedRevision: 1, policy: hard, action: "reset" });
    configure();
    for (let n = 0; n < 14; n++) {
      await (await start()).finish(usage);
      setTime(13 - n);
      const view = service.update(session, { expectedRevision: service.view(session).revision, policy: hard, action: "reset" });
      expect(view).toMatchObject({ amount: "0", unknown: 0, priced: 0, warned: false, since: 13 - n });
    }
    expect(storage.data.closed).toHaveLength(13);
    expect(storage.data.closed[0].scope).toEqual(second);
    expect(storage.data.closed[1]).toMatchObject({ revision: 9, amount: "0.002", priced: 1 });
    expect(storage.data.closed.at(-1)).toMatchObject({ revision: 42 });
  });

  it.each([
    { warnAt: 0, stopAt: null }, { warnAt: 0.2, stopAt: 0.2 }, { warnAt: NaN, stopAt: null },
    { warnAt: Infinity, stopAt: null }, { warnAt: null, stopAt: -1 }, { warnAt: null, stopAt: NaN }, {},
  ])("拒绝非法阈值 %j", policy => {
    const { service } = setup();
    expect(() => service.update(session, { expectedRevision: 0, policy: policy as BudgetPolicy })).toThrow(new BudgetError("invalid"));
  });

  it("拒绝伪造的修改项、价格及范围", () => {
    const { service, storage } = setup();
    const update = { expectedRevision: 0, policy: hard, amount: "0" };
    expect(() => service.update(session, update)).toThrow(new BudgetError("invalid"));
    expect(() => service.check([session], { ...price, priceInput: -1 })).toThrow(new BudgetError("invalid"));
    for (const bad of [{ ...session, id: " " }, { ...session, createdAt: -1 }, { ...session, kind: "background" }]) {
      expect(() => service.view(bad as BudgetScope)).toThrow(new BudgetError("invalid"));
    }
    expect(storage.writes).toBe(0);
  });

  it("只有显式确认才能重开，原型上的单价不作为免费证明", async () => {
    const { service, start, configure } = setup();
    configure();
    await (await start()).finish(usage);
    const inherited = Object.assign(Object.create({ action: "reset" }), { expectedRevision: 3, policy: hard });
    expect(() => service.update(session, inherited)).toThrow(new BudgetError("invalid"));
    expect(service.view(session).amount).toBe("0.002");
    const quote = Object.assign(Object.create(free), { providerId: "test", modelId: "test" });
    expect(() => service.check([session], quote)).toThrow(new BudgetError("price"));
  });
});
