import { expect, it } from "vitest";
import { createBudgetDraft, money, validateBudgetDraft } from "./budgetForm";

it("阈值可全关、单独启用或严格递增，零停止保留", () => {
  expect(validateBudgetDraft(createBudgetDraft())).toEqual({ policy: { warnAt: null, stopAt: null }, errors: {} });
  for (const policy of [{ warnAt: null, stopAt: 0 }, { warnAt: 1e-12, stopAt: 1 }, { warnAt: 2, stopAt: null }]) {
    expect(validateBudgetDraft(createBudgetDraft(policy))).toEqual({ policy, errors: {} });
  }
  const draft = { ...createBudgetDraft(), warnEnabled: true, warnAt: "0", stopEnabled: true, stopAt: "1e-400" };
  expect(validateBudgetDraft(draft)).toEqual({ errors: { warnAt: "budget.dialog.badWarn", stopAt: "budget.dialog.badStop" } });
  expect(validateBudgetDraft({ ...draft, warnAt: " .2 ", stopAt: "2e-1" }).errors.warnAt).toBe("budget.dialog.badOrder");
  expect(validateBudgetDraft({ ...draft, warnEnabled: false, stopAt: "0.0" }).policy?.stopAt).toBe(0);
});

it.each(["1.0000000000000000001", "1e9999", "1e-999999999999999999", "1,2", "-1", "", "+2", "NaN", "Infinity", "0x10"])(
  "拒绝无法无损保存的金额 %s", stopAt => {
    const result = validateBudgetDraft({ ...createBudgetDraft(), stopEnabled: true, stopAt });
    expect(result.policy).toBeUndefined();
    expect(result.errors.stopAt).toBeTruthy();
  },
);

it("极小值与极大值展开为可无损恢复的十进制", () => {
  expect(money(Number.MIN_VALUE)).toBe("0." + "0".repeat(323) + "5");
  expect(money(Number.MAX_VALUE)).not.toContain("e");
  const policy = { warnAt: Number.MIN_VALUE, stopAt: Number.MAX_VALUE };
  expect(validateBudgetDraft(createBudgetDraft(policy)).policy).toEqual(policy);
});
