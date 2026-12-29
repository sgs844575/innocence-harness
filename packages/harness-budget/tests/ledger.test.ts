import { describe, expect, it } from "vitest";
import {
  assertBudgetLedger, BudgetError, compareBudgetAmounts, emptyBudgetLedger, MAX_BUDGET_AMOUNT_LENGTH,
  type BudgetLedger, type BudgetScope,
} from "../src";

const scope: BudgetScope = { kind: "session", id: "a:b 7/测试", createdAt: 1 };
function ledger(): BudgetLedger {
  return {
    ...emptyBudgetLedger(),
    revision: 3,
    accounts: [{
      scope, policy: { warnAt: null, stopAt: 1 }, revision: 3, since: 0,
      amount: "0.3", priced: 1, unknown: 0, acknowledged: 0, warned: false,
    }],
    pending: [{ id: "p", scopes: [scope], price: { providerId: "p", modelId: "m" }, startedAt: 2 }],
  };
}

describe("预算账本", () => {
  it("空账本互不影响，完整账本可往返", () => {
    const first = emptyBudgetLedger();
    expect(first).toEqual({ version: 1, revision: 0, accounts: [], pending: [], closed: [] });
    expect(first.pending).not.toBe(emptyBudgetLedger().pending);
    assertBudgetLedger(first);
    assertBudgetLedger(JSON.parse(JSON.stringify(ledger())));
  });

  it.each(["", "00", "0.0", "01.1", "1.00", "-1", "1.", "1e-8", " NaN", "1".repeat(336), "0." + "1".repeat(331)])(
    "拒绝非规范化金额 %s", (amount) => {
      const value = ledger();
      value.accounts[0].amount = amount;
      expect(() => assertBudgetLedger(value)).toThrow(BudgetError);
    },
  );

  it("比对最大宽度金额保留最后一位差异", () => {
    const large = "9".repeat(335) + "." + "9".repeat(330);
    const value = ledger();
    expect(large).toHaveLength(MAX_BUDGET_AMOUNT_LENGTH);
    value.accounts[0].amount = large;
    assertBudgetLedger(value);
    expect(compareBudgetAmounts(large, large.slice(0, -1) + "8")).toBe(1);
    expect(compareBudgetAmounts("2", "10")).toBe(-1);
    expect(compareBudgetAmounts("0", "0")).toBe(0);
  });

  const cases: [string, (data: BudgetLedger) => void][] = [
    ["额外字段", d => Object.assign(d, { extra: 1 })],
    ["非安全修订", d => { d.revision = Number.MAX_SAFE_INTEGER + 1; }],
    ["重复账户", d => { d.accounts.push(d.accounts[0]); }],
    ["修订超出账本", d => { d.accounts[0].revision = 4; }],
    ["确认计数越过未知", d => { d.accounts[0].acknowledged = 1; }],
    ["无效阈值", d => { d.accounts[0].policy.warnAt = 1; }],
    ["重复请求", d => { d.pending.push(d.pending[0]); }],
    ["重复范围", d => { d.pending[0].scopes.push(scope); }],
    ["空范围", d => { d.pending[0].scopes = []; }],
    ["无账户", d => { d.accounts = []; }],
    ["已使用账本缺失全部账户", d => { d.accounts = []; d.pending = []; }],
    ["未绑定当前账户", d => { d.pending[0].scopes = [{ ...scope, createdAt: 2 }]; }],
    ["后台伪范围", d => { d.accounts[0].scope = { kind: "background", id: "all", createdAt: 2 }; d.pending = []; }],
    ["非法价格", d => { d.pending[0].price.priceInput = Infinity; }],
    ["非法时间", d => { d.pending[0].startedAt = -1; }],
    ["归档覆盖当前修订", d => { d.closed.push(d.accounts[0]); }],
  ];
  it.each(cases)("拒绝 %s", (_name, mutate) => {
    const data = ledger();
    mutate(data);
    expect(() => assertBudgetLedger(data)).toThrow(BudgetError);
  });
});
