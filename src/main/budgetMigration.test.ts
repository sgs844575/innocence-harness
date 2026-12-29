import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BudgetLedger } from "@innocenceharness/harness-budget";
import { createAutomationStore } from "./automationStore";
import { createBudgetStore } from "./budgetStore";
import { planBudgetMigration } from "./budgetMigration";
import { copyAppDataEntries } from "./dataRoot";
import { createPendingInputStore } from "./pendingInputStore";
import { migrateAppData } from "./userDataRoot";

vi.mock("electron", () => ({ app: {} }));

const scope = { kind: "background" as const, id: "all", createdAt: 0 };
const ledger = (revision: number): BudgetLedger => ({
  version: 1, revision,
  accounts: [{
    scope, revision, policy: { warnAt: null, stopAt: 1 }, since: 3,
    amount: String(revision), priced: revision, unknown: 0, acknowledged: 0, warned: false,
  }],
  pending: [], closed: [],
});
const filename = (root: string) => path.join(root, "budgets.json");
const automation = (root: string) => createAutomationStore(path.join(root, "automations.json"));
function initialize(root: string) {
  const store = createBudgetStore(root);
  store.write(store.read(), ledger(1));
  return store;
}

let dir: string, a: string, b: string, c: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "budget-transfer-")));
  [a, b, c] = ["a", "b", "c"].map((key) => path.join(dir, key));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

it("没有预算数据时不创建文件，旧目录中的账本和资格不走普通迁移", async () => {
  const commit = vi.fn();
  await copyAppDataEntries(a, b, commit);
  expect(commit).toHaveBeenCalledOnce();
  expect(fs.existsSync(filename(a))).toBe(false);
  expect(fs.existsSync(filename(b) + ".ownership")).toBe(false);
  initialize(a);
  migrateAppData(a, b);
  expect(fs.existsSync(filename(b))).toBe(false);
  expect(fs.existsSync(filename(b) + ".ownership")).toBe(false);
  expect(createBudgetStore(a).read()).toEqual(ledger(1));
});

it("逐根转移唯一写入资格，旧根不能回空放行或覆盖当前账本与转录", async () => {
  const old = initialize(a);
  await copyAppDataEntries(a, b);
  expect(() => old.read()).toThrow();
  expect(() => createBudgetStore(a).read()).toThrow();
  const current = createBudgetStore(b);
  current.write(current.read(), ledger(2));
  fs.writeFileSync(path.join(a, "sessions.json"), "old");
  fs.writeFileSync(path.join(b, "sessions.json"), "fresh");
  await expect(copyAppDataEntries(a, b)).rejects.toThrow();
  expect(fs.readFileSync(path.join(b, "sessions.json"), "utf8")).toBe("fresh");
  expect(current.read()).toEqual(ledger(2));
  await copyAppDataEntries(b, c);
  await copyAppDataEntries(c, a);
  expect(createBudgetStore(a).read()).toEqual(ledger(2));
  expect(() => old.write(ledger(2), ledger(3))).toThrow();
  expect(() => current.read()).toThrow();
  expect(() => createBudgetStore(c).read()).toThrow();
});

it("指针失败时同时撤销两项移交，原根保留使用权，重复迁入可验证新旧目标", async () => {
  const original = initialize(a);
  const definition = {
    id: "auto", name: "Review", createdAt: 1, updatedAt: 1, enabled: true, maxRuns: 1,
    candidate: {
      trigger: { kind: "manual" as const, expression: "Manual" },
      actions: [{ kind: "review" as const, command: "Review changes." }],
      constraints: [], reviewSummary: "Review changes.",
    },
  };
  automation(a).save(definition);
  const pending = createPendingInputStore(a);
  const message = await pending.put({
    sessionId: "sess_move", sessionCreatedAt: 1, workspaceRoot: dir, workspaceId: "a".repeat(64),
    routeId: "main", taskId: "", turnId: "msg_pending", kind: "queue", text: "queued", attachments: [],
  });
  const observed: unknown[] = [];
  const commit = vi.fn(() => {
    try { observed.push(createBudgetStore(a).read()); } catch { observed.push("retired"); }
    observed.push(createBudgetStore(b).read(), automation(a).list()[0]!.enabled, automation(b).list()[0]!.enabled);
    throw new Error("pointer");
  });
  await expect(copyAppDataEntries(a, b, commit)).rejects.toThrow();
  expect(commit).toHaveBeenCalledOnce();
  expect(observed).toEqual(["retired", ledger(1), false, true]);
  expect(automation(a).list()).toEqual([definition]);
  expect(automation(b).list()).toEqual([]);
  expect(createBudgetStore(b).read().accounts).toEqual([]);
  expect(await pending.list(message.sessionId)).toEqual([message]);
  expect(await createPendingInputStore(b).list(message.sessionId)).toEqual([]);
  original.write(original.read(), ledger(2));
  await copyAppDataEntries(a, b);
  expect(await pending.claim(message, "msg_again")).toBeNull();
  expect(await createPendingInputStore(b).list(message.sessionId)).toEqual([message]);
  const current = createBudgetStore(b);
  current.write(current.read(), ledger(3));
  await expect(copyAppDataEntries(b, a, () => { throw new Error("pointer"); })).rejects.toThrow();
  expect(current.read()).toEqual(ledger(3));
  expect(() => createBudgetStore(a).read()).toThrow();
  await copyAppDataEntries(b, a);
  expect(createBudgetStore(a).read()).toEqual(ledger(3));
  expect(await pending.list(message.sessionId)).toEqual([message]);
});

it("未结请求、独立目标、过期计划和遗失账本都先拒绝，绝不覆盖已有内容", async () => {
  const current = initialize(a);
  const next = ledger(2);
  next.pending.push({ id: "in-flight", scopes: [scope], startedAt: 6, price: { providerId: "p", modelId: "m" } });
  current.write(current.read(), next);
  expect(() => planBudgetMigration(a, b)).toThrow();
  expect(() => planBudgetMigration(b, a)).toThrow();
  current.write(next, ledger(3));
  initialize(c);
  const old = fs.readFileSync(filename(c));
  await expect(copyAppDataEntries(a, c)).rejects.toThrow();
  await expect(copyAppDataEntries(b, c)).rejects.toThrow();
  expect(fs.readFileSync(filename(c))).toEqual(old);
  const transfer = planBudgetMigration(a, b);
  current.write(current.read(), ledger(4));
  expect(() => transfer()).toThrow();
  expect(current.read()).toEqual(ledger(4));
  fs.unlinkSync(filename(c));
  expect(() => planBudgetMigration(a, c)).toThrow();
  expect(() => planBudgetMigration(c, b)).toThrow();
});

it("同名替换、目标手改和损坏记录不能伪装成迁移，报错不泄露路径和原文", async () => {
  initialize(a);
  const transfer = planBudgetMigration(a, b);
  const copy = path.join(a, "copy");
  fs.renameSync(filename(a), copy);
  fs.copyFileSync(copy, filename(a));
  expect(() => transfer()).toThrow();
  await copyAppDataEntries(a, b);
  fs.writeFileSync(filename(a), JSON.stringify(ledger(4)));
  expect(() => planBudgetMigration(b, a)).toThrow();
  fs.mkdirSync(c);
  fs.writeFileSync(filename(c), "private");
  await expect(copyAppDataEntries(b, c)).rejects.toThrow(/^Budget transfer unavailable$/);
  expect(fs.readFileSync(filename(c), "utf8")).toBe("private");
});

it("无标识旧账本补齐资格后再迁回，旧实例不能重新取得写入权", () => {
  fs.mkdirSync(a);
  fs.writeFileSync(filename(a), JSON.stringify(ledger(1)));
  const observer = createBudgetStore(a);
  expect(observer.read()).toEqual(ledger(1));
  planBudgetMigration(a, b)();
  expect(() => observer.read()).toThrow();
  planBudgetMigration(b, a)();
  expect(() => observer.write(ledger(1), ledger(2))).toThrow();
  expect(createBudgetStore(a).read()).toEqual(ledger(1));
});

it("失败撤销不删除已经被同字节同名替换的目标账本", () => {
  initialize(a);
  const migrate = planBudgetMigration(a, b);
  const renamed = path.join(b, "renamed");
  expect(() => migrate(() => {
    fs.renameSync(filename(b), renamed);
    fs.copyFileSync(renamed, filename(b));
    throw new Error("pointer");
  })).toThrow();
  expect(JSON.parse(fs.readFileSync(filename(b), "utf8"))).toEqual(ledger(1));
  expect(() => createBudgetStore(b).read()).toThrow();
});

it("迁出标记与在用标记必须严格区分，残缺或含重复开关的标记不能放宽约束", () => {
  initialize(a);
  planBudgetMigration(a, b)();
  const owner = filename(a) + ".ownership";
  const retired = fs.readFileSync(owner, "utf8");
  for (const changed of [
    retired.replace('"retired":true', '"retired":false'),
    retired.replace('"retired":true', '"retired":true,"retired":false'),
    JSON.stringify({ chain: "-".repeat(36), generation: 2, retired: false }),
  ]) {
    fs.writeFileSync(owner, changed);
    expect(() => createBudgetStore(a).read()).toThrow(/^Budget storage$/);
    expect(() => planBudgetMigration(a, c)).toThrow();
    expect(fs.readFileSync(owner, "utf8")).toBe(changed);
  }
  expect(createBudgetStore(b).read()).toEqual(ledger(1));
});
