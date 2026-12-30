import { describe, expect, it, vi } from "vitest";
import type {
  BudgetApi, BudgetChange, BudgetResult, BudgetSummary, BudgetTarget, BudgetUpdateRequest,
} from "../../../../../shared/budgetIpc";
import { createBudgetState } from "./budgetState";

const session = { kind: "session", id: "one" } as const;
const other = { kind: "session", id: "two" } as const;
const automation = { kind: "automation", id: "one" } as const;
const shared = { kind: "background" } as const;
const policy = { warnAt: 1, stopAt: 2 };
const edit = { expectedRevision: 1, policy };
const source = { ...automation, sessionId: session.id, started: false };
const tick = () => Promise.resolve();

function answer(target: BudgetTarget, patch: Partial<BudgetSummary> = {}): BudgetResult {
  return { ok: true, budget: {
    target, policy, since: 4, revision: 1, pending: 0, warned: true, unknown: 0, acknowledged: 0,
    priced: 2, amount: "1.00000000000000000001", ...patch,
  } };
}

function deferred() {
  let resolve!: (result: BudgetResult) => void;
  const promise = new Promise<BudgetResult>(done => { resolve = done; });
  return { promise, resolve };
}

function sample() {
  const read = vi.fn<BudgetApi["getBudget"]>(async target => answer(target));
  const write = vi.fn<BudgetApi["updateBudget"]>(async ({ target, policy }) => answer(target, { revision: 2, policy }));
  let emit!: (change: BudgetChange) => void;
  const off = vi.fn();
  const on = vi.fn<BudgetApi["onBudgetChanged"]>(fn => { emit = fn; return off; });
  const store = createBudgetState({ getBudget: read, updateBudget: write, onBudgetChanged: on });
  const stop = store.connect();
  function open(target: BudgetTarget) {
    const item = store.scope(target);
    const close = item.subscribe(vi.fn());
    return { ...item, close };
  }
  return { ...store, open, read, write, emit, on, off, stop };
}

describe("预算读取与写入", () => {
  it("相同目标共用读取，关闭最后一个入口再打开必须重查，不同范围同名互不干扰", async () => {
    const app = sample();
    const chat = app.open(session);
    const second = app.open({ ...session });
    const definition = app.open(automation);
    expect(app.read.mock.calls).toEqual([[session], [automation]]);
    await tick();
    expect(chat.snapshot().budget?.amount).toBe("1.00000000000000000001");
    expect(second.snapshot()).toBe(chat.snapshot());
    expect(definition.snapshot().budget?.target).toEqual(automation);
    chat.close();
    app.emit({ event: "changed", target: session });
    expect(app.read).toHaveBeenLastCalledWith(session);
    second.close();
    const again = app.open(session);
    expect(again.snapshot()).toMatchObject({ phase: "loading" });
    expect(again.snapshot().budget).toBeUndefined();
    await tick();
    expect(app.read).toHaveBeenCalledTimes(4);
    expect(again.snapshot().budget?.target).toEqual(session);
  });

  it("关闭、重开和重试后旧读数和旧操作都不会修改新对象", async () => {
    const app = sample();
    const slow = deferred();
    const first = app.open(session);
    await tick();
    const stale = first.snapshot();
    app.read.mockReturnValueOnce(slow.promise);
    stale.refresh();
    first.close();
    const next = app.open(session);
    await tick();
    stale.refresh();
    await expect(stale.update(edit)).resolves.toEqual({ ok: false, reason: "disabled" });
    slow.resolve(answer(session, { revision: 6 }));
    await tick();
    expect(next.snapshot().budget?.revision).toBe(1);
    expect(app.read).toHaveBeenCalledTimes(3);
    expect(app.write).not.toHaveBeenCalled();
  });

  it("重复点击和旧版提交都不会调用写桥，也不透传金额或伪造目标", async () => {
    const app = sample();
    const chat = app.open(session);
    await tick();
    const slow = deferred();
    app.write.mockReturnValueOnce(slow.promise);
    const input = { ...edit, action: "reset" as const, amount: "0", target: other };
    const first = chat.snapshot().update(input);
    expect(chat.snapshot().saving).toBe(true);
    await expect(chat.snapshot().update(input)).resolves.toEqual({ ok: false, reason: "busy" });
    expect(app.write.mock.calls).toEqual([[{ ...edit, action: "reset", target: session }]]);
    slow.resolve(answer(session, { revision: 2 }));
    await expect(first).resolves.toMatchObject({ ok: true });
    expect(chat.snapshot().saving).toBe(false);
    await expect(chat.snapshot().update(edit)).resolves.toEqual({ ok: false, reason: "stale" });
    expect(app.write).toHaveBeenCalledOnce();
  });

  it("保存期间通知先取得更高版本时，旧回执不能覆盖更新或假装成功", async () => {
    const app = sample();
    const chat = app.open(session);
    await tick();
    const slow = deferred();
    app.write.mockReturnValueOnce(slow.promise);
    const commit = chat.snapshot().update(edit);
    app.read.mockResolvedValueOnce(answer(session, { revision: 3, pending: 1 }));
    app.emit({ event: "changed", target: session });
    await tick();
    slow.resolve(answer(session, { revision: 2 }));
    await expect(commit).resolves.toEqual({ ok: false, reason: "stale" });
    expect(chat.snapshot()).toMatchObject({ saving: false, phase: "ready", budget: { revision: 3, pending: 1 } });
  });

  it("保存期间到达的较旧读数不会把已确认的新版本替换为读取失败", async () => {
    const app = sample();
    const chat = app.open(session);
    await tick();
    const slow = deferred();
    app.read.mockReturnValueOnce(slow.promise);
    const commit = chat.snapshot().update(edit);
    chat.snapshot().refresh();
    await commit;
    slow.resolve(answer(session));
    await tick();
    expect(chat.snapshot()).toMatchObject({ phase: "ready", budget: { revision: 2 } });
  });

  it("读取错误不显示旧金额或默认零，失败重试按发起顺序生效", async () => {
    const app = sample();
    const chat = app.open(session);
    await tick();
    app.read.mockRejectedValueOnce(new Error("private"));
    chat.snapshot().refresh();
    await tick();
    expect(chat.snapshot()).toMatchObject({ phase: "failed", reason: "storage" });
    expect(chat.snapshot().budget).toBeUndefined();
    const slow = deferred();
    app.read.mockReturnValueOnce(slow.promise);
    chat.snapshot().refresh();
    chat.snapshot().refresh();
    await tick();
    slow.resolve({ ok: false, reason: "missing" });
    await tick();
    expect(chat.snapshot().phase).toBe("ready");
    expect(chat.snapshot().reason).toBeUndefined();
  });

  it("目标错误和不完整回执按存储异常处理，不能写入错误对象", async () => {
    const app = sample();
    app.read.mockResolvedValueOnce(answer(other));
    const chat = app.open(session);
    await tick();
    expect(chat.snapshot()).toMatchObject({ phase: "failed", reason: "storage" });
    chat.snapshot().refresh();
    await tick();
    app.write.mockResolvedValueOnce({ ok: true } as BudgetResult);
    await expect(chat.snapshot().update(edit)).resolves.toEqual({ ok: false, reason: "storage" });
    expect(chat.snapshot()).toMatchObject({ saving: false, budget: { target: session, revision: 1 } });
  });

  it("损坏的金额和非有限阈值不进入金额展示", async () => {
    const app = sample();
    app.read.mockResolvedValueOnce(answer(session, { amount: "unavailable" }))
      .mockResolvedValueOnce(answer(session, { policy: { warnAt: 1, stopAt: Number.NaN } }));
    const chat = app.open(session);
    await tick();
    expect(chat.snapshot()).toMatchObject({ phase: "failed", reason: "storage" });
    chat.snapshot().refresh();
    await tick();
    expect(chat.snapshot().budget).toBeUndefined();
    expect(chat.snapshot().phase).toBe("failed");
  });

  it("未知写回异常保留已确认读数，过期错误必须显式复核", async () => {
    const app = sample();
    const chat = app.open(session);
    await tick();
    app.write.mockRejectedValueOnce(new Error("private")).mockResolvedValueOnce({ ok: false, reason: "stale" });
    await expect(chat.snapshot().update(edit)).resolves.toEqual({ ok: false, reason: "storage" });
    expect(chat.snapshot()).toMatchObject({ saving: false, budget: { revision: 1 } });
    await expect(chat.snapshot().update(edit)).resolves.toEqual({ ok: false, reason: "stale" });
    await expect(chat.snapshot().update(edit)).resolves.toEqual({ ok: false, reason: "stale" });
    expect(app.write).toHaveBeenCalledTimes(2);
    expect(app.read).toHaveBeenCalledOnce();
    chat.snapshot().refresh();
    await tick();
    await expect(chat.snapshot().update(edit)).resolves.toMatchObject({ ok: true });
  });

  it("最后入口关闭后写入尚未返回，重新打开不能展示旧金额或重复提交", async () => {
    const app = sample();
    const first = app.open(session);
    await tick();
    const slow = deferred();
    app.write.mockReturnValueOnce(slow.promise);
    const save = first.snapshot().update(edit);
    first.close();
    const chat = app.open(session);
    expect(chat.snapshot()).toMatchObject({ phase: "loading", saving: true });
    expect(chat.snapshot().budget).toBeUndefined();
    await expect(chat.snapshot().update(edit)).resolves.toMatchObject({ reason: "busy" });
    expect(app.read).toHaveBeenCalledTimes(2);
    slow.resolve(answer(session, { revision: 2 }));
    await save;
    expect(chat.snapshot()).toMatchObject({ phase: "ready", budget: { revision: 2 }, saving: false });
  });

  it("通知桥异常显示不可读，显式重试可恢复，释放异常时仍失效", async () => {
    const off = vi.fn(() => { throw new Error("private"); });
    const getBudget = vi.fn<BudgetApi["getBudget"]>(async target => answer(target));
    const onBudgetChanged = vi.fn<BudgetApi["onBudgetChanged"]>()
      .mockImplementationOnce(() => { throw new Error("private"); }).mockReturnValue(off);
    const app = createBudgetState({ getBudget, updateBudget: vi.fn(), onBudgetChanged });
    const stop = app.connect();
    const chat = app.scope(session);
    chat.subscribe(vi.fn());
    expect(chat.snapshot()).toMatchObject({ phase: "failed", reason: "storage" });
    expect(getBudget).not.toHaveBeenCalled();
    chat.snapshot().refresh();
    await tick();
    expect(chat.snapshot().phase).toBe("ready");
    const stale = chat.snapshot();
    stop();
    stale.refresh();
    expect(getBudget).toHaveBeenCalledOnce();
    expect(off).toHaveBeenCalledOnce();
  });

  it("重复连接只保留一个客户端订阅，最后一个持有者才释放", () => {
    const app = sample();
    const stop = app.connect();
    expect(app.on).toHaveBeenCalledOnce();
    app.stop();
    app.stop();
    expect(app.off).not.toHaveBeenCalled();
    stop();
    expect(app.off).toHaveBeenCalledOnce();
  });
});

describe("通知与归属", () => {
  it("未打开的自动化只接受有凭据的关联拦截，正确区分启动前和启动后", () => {
    const app = sample();
    const item = app.scope(automation);
    const spy = vi.fn();
    const release = item.watch(spy);
    app.emit({ event: "warning", target: session, source });
    app.emit({ event: "blocked", target: other, source, reason: "limit" });
    expect(spy).not.toHaveBeenCalled();
    const limit = { event: "blocked", target: session, source, reason: "limit" } as const;
    app.emit(limit);
    expect(item.notice()).toEqual(limit);
    expect(app.scope({ kind: "automation", id: "sibling" }).notice()).toBeUndefined();
    app.emit({ ...limit, source: { ...source, started: true } });
    expect(item.notice()?.source).toMatchObject({ started: true });
    expect(app.read).not.toHaveBeenCalled();
    release();
    app.emit({ event: "changed", target: session });
    expect(item.notice()).toBeUndefined();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("同笔请求两套预算均拦截时保留各自的实际原因，不能让关联事件覆盖直接事件", async () => {
    const app = sample();
    const chat = app.open(session);
    const job = app.open(automation);
    await tick();
    app.emit({ event: "blocked", target: session, source, reason: "price" });
    app.emit({ event: "blocked", target: automation, source, reason: "limit" });
    await tick();
    expect(chat.snapshot().notice).toMatchObject({ target: session, reason: "price" });
    expect(job.snapshot().notice).toMatchObject({ target: automation, reason: "limit" });
  });

  it("同一后台预算拦截两条作业，分别保留来源，随后成功清理所有副本", async () => {
    const app = sample();
    const a = app.open(session);
    const b = app.open(other);
    await tick();
    for (const { id } of [session, other]) {
      app.emit({ event: "blocked", target: shared, source: { kind: "background", sessionId: id }, reason: "price" });
    }
    expect(a.snapshot().notice?.source).toEqual({ kind: "background", sessionId: "one" });
    expect(b.snapshot().notice?.source).toEqual({ kind: "background", sessionId: "two" });
    expect(app.read).toHaveBeenCalledTimes(2);
    app.emit({ event: "changed", target: shared });
    expect(a.snapshot().notice).toBeUndefined();
    expect(b.snapshot().notice).toBeUndefined();
  });

  it.each(["reset", "acknowledge", undefined] as const)("成功操作 %s 清除已过期的实际拦截及其关联副本", async action => {
    const app = sample();
    const a = app.open(session);
    app.emit({ event: "blocked", target: session, source, reason: "price" });
    await tick();
    const request: Omit<BudgetUpdateRequest, "target"> = { ...edit, policy: { warnAt: null, stopAt: null }, action };
    await a.snapshot().update(request);
    expect(a.snapshot().notice).toBeUndefined();
    expect(app.scope(automation).notice()).toBeUndefined();
  });

  it("同一周期和阈值的提醒只提示一次，重开后重查金额，新阈值仍可提示", async () => {
    const app = sample();
    const a = app.open(session);
    app.emit({ event: "warning", target: session });
    await tick();
    expect(a.snapshot().notice?.event).toBe("warning");
    a.snapshot().dismiss();
    a.close();
    const b = app.open(session);
    app.emit({ event: "warning", target: session });
    await tick();
    expect(b.snapshot().notice).toBeUndefined();
    expect(b.snapshot().budget?.amount).toBe("1.00000000000000000001");
    app.read.mockResolvedValueOnce(answer(session, { revision: 2, policy: { ...policy, warnAt: 0.1 } }));
    app.emit({ event: "warning", target: session });
    await tick();
    expect(b.snapshot().notice?.event).toBe("warning");
  });

  it("调低阈值先收到越线事件再收到保存成功，不能清除刚发生的提醒", async () => {
    const app = sample();
    const chat = app.open(session);
    await tick();
    app.read.mockResolvedValueOnce(answer(session, { revision: 2 }));
    const saved = chat.snapshot().update(edit);
    app.emit({ event: "warning", target: session });
    await saved;
    await tick();
    expect(chat.snapshot().notice?.event).toBe("warning");
  });

  it("先前窗口残留回调在卸载和重连后不污染新对象", async () => {
    const app = sample();
    app.stop();
    app.connect();
    const chat = app.open(session);
    await tick();
    app.emit({ event: "blocked", target: session, reason: "storage" });
    expect(chat.snapshot().notice).toBeUndefined();
    expect(app.read).toHaveBeenCalledOnce();
    expect(app.off).toHaveBeenCalledOnce();
  });

  it("自动化再次成功只清自己的旧转发，受限会话和另一自动化的结果都保留", async () => {
    const app = sample();
    const chat = app.open(session);
    const first = app.scope(automation);
    const second = app.scope({ kind: "automation", id: "peer" });
    app.emit({ event: "blocked", target: session, reason: "price", source });
    app.emit({ event: "blocked", target: session, reason: "price", source: { ...source, id: "peer" } });
    app.emit({ event: "changed", target: automation });
    await tick();
    expect(first.notice()).toBeUndefined();
    expect(second.notice()?.reason).toBe("price");
    expect(chat.snapshot().notice?.reason).toBe("price");
    app.emit({ event: "changed", target: session });
    expect(second.notice()).toBeUndefined();
    expect(chat.snapshot().notice).toBeUndefined();
  });

  it("连续模型步的普通变更保留提醒，关闭后随后到账也不会重复提醒", async () => {
    const app = sample();
    app.emit({ event: "warning", target: session });
    app.emit({ event: "changed", target: session });
    const chat = app.open(session);
    await tick();
    expect(chat.snapshot().notice?.event).toBe("warning");
    chat.snapshot().dismiss();
    app.read.mockResolvedValueOnce(answer(session, { revision: 2, pending: 1 }));
    app.emit({ event: "changed", target: session });
    await tick();
    app.read.mockResolvedValueOnce(answer(session, { revision: 3, priced: 3 }));
    app.emit({ event: "warning", target: session });
    await tick();
    expect(chat.snapshot().notice).toBeUndefined();
    expect(chat.snapshot().budget?.priced).toBe(3);
  });

  it("门槛改变的回读到达之前，不用旧金额展示新提醒", async () => {
    const app = sample();
    const chat = app.open(session);
    await tick();
    const late = deferred();
    app.read.mockReturnValueOnce(late.promise);
    app.emit({ event: "warning", target: session });
    expect(chat.snapshot().notice).toBeUndefined();
    late.resolve(answer(session, { revision: 2, amount: "1.6", policy: { warnAt: 1.5, stopAt: 2 } }));
    await tick();
    expect(chat.snapshot()).toMatchObject({ notice: { event: "warning" }, budget: { amount: "1.6" } });
  });

  it("一次结算多个门槛时先展示停止，关闭后不再弹出更低级别，新增缺口仍应提示", async () => {
    const app = sample();
    const chat = app.open(session);
    app.read.mockResolvedValue(answer(session, { blocked: "limit", amount: "2", unknown: 1 }));
    for (const event of ["warning", "limit", "unknown"] as const) app.emit({ event, target: session });
    await tick();
    expect(chat.snapshot().notice?.event).toBe("limit");
    chat.snapshot().dismiss();
    expect(chat.snapshot().notice).toBeUndefined();
    app.emit({ event: "unknown", target: session });
    await tick();
    expect(chat.snapshot().notice).toBeUndefined();
    app.read.mockResolvedValue(answer(session, { revision: 2, blocked: "limit", amount: "2", unknown: 2 }));
    app.emit({ event: "unknown", target: session });
    await tick();
    expect(chat.snapshot().notice?.event).toBe("unknown");
    app.read.mockResolvedValue(answer(session, { revision: 3, unknown: 2, acknowledged: 2 }));
    app.emit({ event: "changed", target: session });
    await tick();
    expect(chat.snapshot().notice).toBeUndefined();
  });

  it("重新核对发现停止阈值已禁用时，不保留已失效的价格拦截和来源副本", async () => {
    const app = sample();
    app.emit({ event: "blocked", reason: "price", source, target: session });
    app.read.mockResolvedValue(answer(session, { revision: 2, policy: { warnAt: 1, stopAt: null } }));
    const chat = app.open(session);
    await tick();
    expect(chat.snapshot().notice).toBeUndefined();
    expect(app.scope(automation).notice()).toBeUndefined();
  });

  it("目标已不存在时清除缓存拦截，后续同名对象不继承通知", async () => {
    const app = sample();
    app.emit({ event: "blocked", target: session, source, reason: "price" });
    app.read.mockResolvedValueOnce({ ok: false, reason: "missing" });
    const chat = app.open(session);
    await tick();
    expect(chat.snapshot()).toMatchObject({ phase: "failed", reason: "missing" });
    expect(chat.snapshot().notice).toBeUndefined();
    expect(app.scope(automation).notice()).toBeUndefined();
    chat.close();
    const again = app.open(session);
    await tick();
    expect(again.snapshot().notice).toBeUndefined();
  });

  it("过期的启动前拦截不覆盖另一目标会话上实际开始后的拦截", async () => {
    const app = sample();
    const job = app.open(automation);
    app.emit({ event: "blocked", reason: "limit", source, target: automation });
    app.emit({ event: "blocked", reason: "price", source: { ...source, started: true, sessionId: other.id }, target: other });
    await tick();
    expect(job.snapshot().notice).toMatchObject({ reason: "price", source: { started: true, sessionId: other.id } });
  });

  it("未打开对象也可接收通知，缓存有界且不会批量查询", () => {
    const app = sample();
    for (let j = 0; j < 200; j++) {
      app.emit({ event: "blocked", target: { kind: "automation", id: String(j) }, reason: "storage" });
    }
    expect(app.scope({ kind: "automation", id: "0" }).notice()).toBeUndefined();
    expect(app.scope({ kind: "automation", id: "199" }).notice()?.reason).toBe("storage");
    expect(app.read).not.toHaveBeenCalled();
  });
});
