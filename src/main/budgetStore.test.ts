import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BudgetLedger, BudgetScope } from "@innocenceharness/harness-budget";
import { createBudgetStore } from "./budgetStore";

const scope: BudgetScope = { kind: "session", id: "sess_target", createdAt: 1 };
const empty = (): BudgetLedger => ({ version: 1, revision: 0, accounts: [], closed: [], pending: [] });
const ledger = (revision = 1): BudgetLedger => ({
  ...empty(), revision,
  accounts: [{
    scope, revision, policy: { warnAt: null, stopAt: 1 }, since: 2,
    amount: "0.25", priced: 1, unknown: 0, acknowledged: 0, warned: false,
  }],
});
const reserve = (revision = 2): BudgetLedger => ({
  ...ledger(revision),
  pending: [{ id: "pending_1", scopes: [scope], startedAt: 3, price: {
    providerId: "provider_id", modelId: "model_id", priceInput: 1, priceCachedInput: 1, priceOutput: 2,
  } }],
});
const storageError = /^Budget storage$/;

let root: string;
let file: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "budget-store-")));
  file = path.join(root, "budgets.json");
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe("预算私有存储", () => {
  it("新根读取没有副作用，写入后按独立快照读回，未结记录不会因旁观打开而改变", () => {
    const untouched = path.join(root, "missing");
    expect(createBudgetStore(untouched).read()).toEqual(empty());
    expect(fs.existsSync(untouched)).toBe(false);
    const store = createBudgetStore(root);
    const fresh = store.read();
    expect(fresh).toEqual(empty());
    expect(fs.readdirSync(root)).toEqual([]);
    const first = ledger();
    store.write(fresh, first);
    first.accounts[0]!.amount = "0";
    expect(store.read()).toEqual(ledger());
    const next = reserve();
    store.write(ledger(), next);
    const snapshot = createBudgetStore(root).read();
    expect(snapshot).toEqual(next);
    snapshot.pending[0]!.price.modelId = "changed";
    expect(store.read()).toEqual(next);
    expect(fs.existsSync(file + ".ownership")).toBe(true);
    if (process.platform !== "win32") expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("拒绝旧快照、同修订手改、同名替换与越级修订，不覆盖当前文件", () => {
    const a = createBudgetStore(root);
    const b = createBudgetStore(root);
    const stale = b.read();
    a.write(a.read(), ledger());
    expect(() => b.write(stale, ledger())).toThrow(storageError);
    expect(b.read()).toEqual(ledger());
    expect(() => a.write(ledger(), reserve(3))).toThrow(storageError);
    const prior = fs.readFileSync(file);
    const other = path.join(root, "saved");
    fs.renameSync(file, other);
    fs.copyFileSync(other, file);
    expect(() => a.write(ledger(), reserve())).toThrow(storageError);
    expect(fs.readFileSync(file)).toEqual(prior);
    const changed = ledger();
    changed.accounts[0]!.amount = "0.12";
    fs.writeFileSync(file, JSON.stringify(changed));
    expect(() => b.write(ledger(), reserve())).toThrow(storageError);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(changed);
  });

  it("已使用账户和修订不得回退，明确结转时保留旧周期", () => {
    const store = createBudgetStore(root);
    const first = ledger();
    store.write(store.read(), first);
    const cleared = ledger(2);
    cleared.accounts[0]!.amount = "0";
    cleared.accounts[0]!.priced = 0;
    expect(() => store.write(first, { ...empty(), revision: 2 })).toThrow(storageError);
    expect(() => store.write(first, cleared)).toThrow(storageError);
    const closed = { ...cleared, closed: first.accounts };
    store.write(first, closed);
    expect(createBudgetStore(root).read()).toEqual(closed);
  });

  it("已签发资格后丢失主文件不视作新账本，现有实例也不能接受资格丢失", () => {
    const store = createBudgetStore(root);
    store.write(store.read(), ledger());
    const ticket = file + ".ownership";
    const marker = fs.readFileSync(ticket);
    fs.unlinkSync(ticket);
    expect(() => store.read()).toThrow(storageError);
    expect(() => store.write(ledger(), reserve())).toThrow(storageError);
    fs.writeFileSync(ticket, marker);
    fs.unlinkSync(file);
    expect(() => createBudgetStore(root).read()).toThrow(storageError);
    expect(() => createBudgetStore(root).write(empty(), ledger())).toThrow(storageError);
    expect(fs.existsSync(file)).toBe(false);
  });

  it("旧版独立账本不回空；首次签发中断和首次绑定后的写入失败都不能放宽已有约束", () => {
    fs.writeFileSync(file, JSON.stringify(ledger(), null, 2) + "\n");
    const store = createBudgetStore(root);
    expect(store.read()).toEqual(ledger());
    const rename = fs.renameSync;
    for (const blocked of [file + ".ownership", file]) {
      const deny = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (to === blocked) throw new Error("private path");
        rename(from, to);
      });
      expect(() => store.write(ledger(), reserve())).toThrow(storageError);
      deny.mockRestore();
      expect(createBudgetStore(root).read()).toEqual(ledger());
    }
    store.write(ledger(), reserve());
    expect(createBudgetStore(root).read()).toEqual(reserve());
    expect(fs.existsSync(file + ".ownership")).toBe(true);
  });

  it("首次落盘确定未替换时撤回空标识，重试成功；替换已确认的丢失回执不重复提交", () => {
    const store = createBudgetStore(root);
    const rename = fs.renameSync;
    const fail = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === file) throw new Error("private path");
      rename(from, to);
    });
    expect(() => store.write(empty(), ledger())).toThrow(storageError);
    fail.mockRestore();
    expect(fs.readdirSync(root)).toEqual([]);
    const lost = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      throw new Error("receipt");
    });
    store.write(store.read(), ledger());
    lost.mockRestore();
    expect(store.read()).toEqual(ledger());
  });

  it("回读资格不明时拒绝旧实例继续放行，重开后只保留已写的未结事实", () => {
    const store = createBudgetStore(root);
    store.write(store.read(), ledger());
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      rename(from, to);
      vi.spyOn(fs, "openSync").mockImplementationOnce(() => { throw new Error("private"); });
    });
    expect(() => store.write(ledger(), reserve())).toThrow(storageError);
    expect(() => store.read()).toThrow(storageError);
    expect(() => store.write(ledger(), reserve())).toThrow(storageError);
    expect(createBudgetStore(root).read()).toEqual(reserve());
  });

  it("损坏、越界、链接或额外私密信息一律报固定错误并保留原件", () => {
    for (const text of ["", "private raw", JSON.stringify({ ...ledger(), version: 2 }),
      JSON.stringify({ ...ledger(), prompt: "private" }), JSON.stringify({ ...reserve(), accounts: [] })]) {
      fs.writeFileSync(file, text);
      expect(() => createBudgetStore(root).read()).toThrow(storageError);
      expect(() => createBudgetStore(root).write(empty(), ledger())).toThrow(storageError);
      expect(fs.readFileSync(file, "utf8")).toBe(text);
    }
    fs.truncateSync(file, 64 * 1024 * 1024 + 1);
    expect(() => createBudgetStore(root).read()).toThrow(storageError);
    fs.writeFileSync(file, JSON.stringify(ledger()));
    fs.linkSync(file, file + ".alias");
    expect(() => createBudgetStore(root).read()).toThrow(storageError);
    expect(() => createBudgetStore(root).write(ledger(), reserve())).toThrow(storageError);
    expect(fs.statSync(file).nlink).toBe(2);
  });

  it("为每笔可能结算的修订与实际计数留足安全整数空间，拒绝临界预约", () => {
    const max = Number.MAX_SAFE_INTEGER;
    const base = ledger(max - 1);
    fs.writeFileSync(file, JSON.stringify(base));
    const store = createBudgetStore(root);
    expect(() => store.write(store.read(), reserve(max))).toThrow(storageError);
    expect(store.read()).toEqual(base);
    for (const field of ["priced", "unknown"] as const) {
      const overflow = reserve();
      overflow.accounts[0]![field] = max;
      fs.writeFileSync(file, JSON.stringify(ledger()));
      const fresh = createBudgetStore(root);
      expect(() => fresh.write(fresh.read(), overflow)).toThrow(storageError);
    }
  });

  it("在途价目或归属不能被同编号的新记录替换，未处理账户不能沿用原修订", () => {
    const store = createBudgetStore(root);
    store.write(store.read(), ledger());
    const unversioned = reserve();
    unversioned.accounts[0]!.revision = 1;
    expect(() => store.write(ledger(), unversioned)).toThrow(storageError);
    store.write(ledger(), reserve());
    const changed = reserve(3);
    changed.pending[0]!.price.priceInput = 0;
    expect(() => store.write(reserve(), changed)).toThrow(storageError);
    expect(store.read()).toEqual(reserve());
  });

  it("首次签发资格时断电，旧账户保留原值，未发布的新单不能算作已接收", () => {
    fs.writeFileSync(file, JSON.stringify(ledger()));
    const store = createBudgetStore(root);
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      rename(from, to);
      vi.spyOn(fs, "openSync").mockImplementationOnce(() => { throw new Error("interrupted"); });
    });
    expect(() => store.write(ledger(), reserve())).toThrow(storageError);
    expect(() => store.read()).toThrow(storageError);
    expect(createBudgetStore(root).read()).toEqual(ledger());
  });
});
