import { expect, it } from "vitest";
import type { BudgetChange, BudgetSummary } from "../../../../../shared/budgetIpc";
import { createT } from "../../../lib/i18n";
import { sessionBudgetView } from "./sessionBudgetView";

const t = createT("zh-CN");
const target = { kind: "session", id: "session" } as const;
const base: BudgetSummary = {
  target, amount: "0.002", policy: { warnAt: 0.002, stopAt: 0.004 },
  revision: 2, since: 1, acknowledged: 0, pending: 0, unknown: 0, priced: 1, warned: true,
};
const event = (type: BudgetChange["event"]): BudgetChange => ({ target, event: type });
const view = (change?: BudgetChange, row = base) => sessionBudgetView(target.id, row, change, t);

it("提醒、到限和真正拒绝是独立信号，不从静态金额推断拦截", () => {
  expect(view().notice).toBeUndefined();
  expect(view(event("changed")).notice).toBeUndefined();
  expect(view(event("warning")).notice?.title).toContain("提醒金额");
  const limited: BudgetSummary = { ...base, blocked: "limit", amount: "0.006" };
  expect(view(undefined, limited).notice).toBeUndefined();
  expect(view(event("limit"), limited).notice?.detail).toContain("下一次");
  expect(view({ ...event("blocked"), reason: "limit" }, limited).notice?.title).toContain("未发出");
  expect(view({ ...event("blocked"), reason: "storage" }, limited).notice?.title).not.toContain("未发出");
});

it("恢复计费缺口和价格设置分别有明确入口，提醒状态不能冒充停止", () => {
  const gap: BudgetSummary = { ...base, unknown: 1, blocked: "unknown" };
  expect(view(event("unknown"), gap).notice?.detail).toContain("核对");
  expect(view(event("unknown"), { ...gap, blocked: undefined, policy: { warnAt: 1, stopAt: null } })
    .notice?.detail).toContain("未包含");
  expect(view({ ...event("blocked"), reason: "price" }).notice?.manage).toBe(true);
  expect(view({ ...event("blocked"), reason: "unknown" }, gap).notice?.manage).toBe(false);
});

it("切换会话、关闭预算后不显示上个对象的金额，零价和很长的有效金额均完整保留", () => {
  const next = sessionBudgetView("other", base, event("warning"), t);
  expect(next.amount).toBeUndefined();
  expect(next.notice).toBeUndefined();
  expect(view(undefined, { ...base, policy: { warnAt: null, stopAt: null } }).amount).toBeUndefined();
  for (const amount of ["0", "0.0000000000000000000000000001", "1" + "0".repeat(240)]) {
    expect(view(undefined, { ...base, amount }).amount).toEqual(amount);
  }
  expect(view({ ...event("blocked"), reason: "price", target: { kind: "automation", id: "different" } })
    .notice).toBeUndefined();
});
