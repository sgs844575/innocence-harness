import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createBudgetService, type BudgetScope } from "@innocenceharness/harness-budget";
import { planBudgetMigration } from "./budgetMigration";
import { createBudgetStore } from "./budgetStore";

const session: BudgetScope = { kind: "session", id: "chat", createdAt: 1 };
const auto: BudgetScope = { kind: "automation", id: "job #1", createdAt: 2 };
const shared: BudgetScope = { kind: "background", id: "all", createdAt: 0 };
const policy = { warnAt: 0.002, stopAt: 0.004 };
const price = { providerId: "p", modelId: "m", priceInput: 2, priceCachedInput: 1, priceOutput: 4 };
const usage = { inputTokens: 1000, cachedInputTokens: 400, outputTokens: 100 };
const start = (root: string) => createBudgetService({ storage: createBudgetStore(root), now: () => 20 });
let dir: string;
beforeEach(() => { dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "budget-usage-"))); });
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

it("实际服务默认关闭时不建文件，分摊额度、重启和重置周期始终复用同一本账", async () => {
  const root = path.join(dir, "from");
  const target = path.join(dir, "to");
  const service = start(root);
  service.recover();
  expect(await service.gate([session], price).begin()).toBeUndefined();
  expect(fs.existsSync(root)).toBe(false);
  for (const scope of [session, auto, shared]) service.update(scope, { expectedRevision: 0, policy });
  const receipt = await service.gate([session, auto, shared, auto], price).begin();
  expect(service.view(auto).pending).toBe(1);
  expect(() => planBudgetMigration(root, target)).toThrow();
  await receipt!.finish(usage);
  for (const scope of [session, auto, shared]) {
    expect(service.view(scope)).toMatchObject({ priced: 1, amount: "0.002", warned: true, pending: 0 });
  }
  planBudgetMigration(root, target)();
  expect(() => service.check([auto], price)).toThrow();
  const current = start(target);
  await (await current.gate([session, auto], price).begin())!.finish(usage);
  expect(() => start(target).check([auto], price)).toThrow("limit");
  for (let i = 0; i < 14; i++) {
    current.update(auto, { expectedRevision: current.view(auto).revision, policy, action: "reset" });
  }
  planBudgetMigration(target, root)();
  const reopened = start(root);
  expect(reopened.view(auto)).toMatchObject({ amount: "0", priced: 0 });
  expect(reopened.view(session)).toMatchObject({ amount: "0.004", blocked: "limit" });
  expect(createBudgetStore(root).read().closed).toHaveLength(12);
  await current.dispose();
  await service.dispose();
  await reopened.dispose();
});

it("结算落盘失败后重启只登记一次不明，确认缺口不删除原来的已知金额", async () => {
  const service = start(dir);
  service.update(session, { expectedRevision: 0, policy });
  await (await service.gate([session], price).begin())!.finish(usage);
  const abandoned = await service.gate([session], price).begin();
  const fail = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("private"); });
  await expect(abandoned!.finish(usage)).rejects.toThrow(/^Budget storage$/);
  fail.mockRestore();
  expect(service.busy()).toBe(false);
  expect(() => service.check([session], price)).toThrow("storage");
  const next = start(dir);
  expect(next.view(session)).toMatchObject({ amount: "0.002", pending: 1 });
  next.recover();
  const result = next.view(session);
  expect(result).toMatchObject({ priced: 1, unknown: 1, acknowledged: 0, blocked: "unknown", amount: "0.002" });
  next.recover();
  expect(next.view(session)).toEqual(result);
  next.update(session, { expectedRevision: result.revision, action: "acknowledge", policy });
  expect(start(dir).view(session)).toMatchObject({ amount: "0.002", unknown: 1, acknowledged: 1 });
  await service.dispose();
  await next.dispose();
});
