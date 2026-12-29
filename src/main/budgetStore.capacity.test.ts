import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BudgetAccount, BudgetLedger, BudgetScope } from "@innocenceharness/harness-budget";
import { createBudgetStore } from "./budgetStore";

// 缩小预留总额，真实文件的 64 MiB 读取边界另测。
vi.mock("./localDocumentFile", async (original) => ({
  ...await original<typeof import("./localDocumentFile")>(), MAX_DOCUMENT_BYTES: 4096,
}));

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "budget-room-"))); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

const scopes: BudgetScope[] = [
  { kind: "session", id: "sess_1", createdAt: 1 },
  { kind: "automation", id: "job_1", createdAt: 1 },
];
const account = (scope: BudgetScope): BudgetAccount => ({
  scope, policy: { warnAt: 1, stopAt: null }, revision: 1, since: 1,
  amount: "0", priced: 9, unknown: 9, acknowledged: 0, warned: false,
});
function setup(margin: number) {
  const pending: BudgetLedger = {
    version: 1, revision: 9, accounts: scopes.map((scope) => ({ ...account(scope), revision: 9 })),
    pending: [{ id: "p", scopes, price: { providerId: "p", modelId: "m" }, startedAt: 2 }], closed: [],
  };
  const padding = account({ kind: "session", id: "a", createdAt: 3 });
  pending.accounts.push(padding);
  padding.scope.id += "x".repeat(4096 - Buffer.byteLength(JSON.stringify(pending)) - margin);
  const previous = { ...pending, revision: 8, accounts: [...scopes.map((s) => ({ ...account(s), revision: 8 })), padding], pending: [] };
  fs.writeFileSync(path.join(root, "budgets.json"), JSON.stringify(previous));
  return { previous, pending, store: createBudgetStore(root) };
}

it("同时受两个预算约束时预留两份结算空间及修订和计数进位，不够则在登记前拒绝", () => {
  const { previous, pending, store } = setup(1330);
  expect(() => store.write(previous, pending)).toThrow(/^Budget storage$/);
  expect(store.read()).toEqual(previous);
});

it("已接收的结算可以写入两个最大宽度金额与进位计数", () => {
  const { previous, pending, store } = setup(1340);
  store.write(previous, pending);
  const settled = structuredClone(pending);
  settled.revision++;
  settled.pending = [];
  for (const entry of settled.accounts.slice(0, 2)) {
    entry.amount = "9".repeat(335) + "." + "9".repeat(330);
    entry.revision++;
    entry.priced++;
  }
  store.write(pending, settled);
  expect(createBudgetStore(root).read()).toEqual(settled);
});
