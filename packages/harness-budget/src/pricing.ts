import { Decimal } from "decimal.js";
import type { UsageMetadata } from "@innocenceharness/harness-providers";
import { isCount } from "./ledger";
import type { BudgetPrice } from "./types";

// 单独配置足以保留账本全部有效数字的精度，不受其他模块设置影响。
const Amount = Decimal.clone({ precision: 700 });

export function compareBudgetAmounts(a: string, b: string): number {
  return new Amount(a).cmp(b);
}

export function reached(amount: string, threshold: number | null): boolean {
  return threshold !== null && new Amount(amount).gte(threshold);
}

export function free(price: BudgetPrice): boolean {
  return price.priceInput === 0 && price.priceCachedInput === 0 && price.priceOutput === 0;
}

export function incomplete(price: BudgetPrice): boolean {
  return price.priceInput === undefined || price.priceCachedInput === undefined || price.priceOutput === undefined;
}

export function addAmount(current: string, amount: string): string {
  return new Amount(current).plus(amount).toFixed();
}

export function priceUsage(price: BudgetPrice, usage?: UsageMetadata): string | undefined {
  if (free(price)) return "0";
  if (!usage) return;
  const { inputTokens, outputTokens, cachedInputTokens = 0, reasoningTokens = 0 } = usage;
  if (!isCount(inputTokens) || !isCount(outputTokens)
      || !isCount(cachedInputTokens) || cachedInputTokens > inputTokens
      || !isCount(reasoningTokens) || reasoningTokens > outputTokens
      || (usage.totalTokens !== undefined && !isCount(usage.totalTokens))) return;
  const uncached = inputTokens - cachedInputTokens;
  const input = uncached === 0 ? 0 : price.priceInput;
  const cached = cachedInputTokens === 0 ? 0 : price.priceCachedInput;
  const output = outputTokens === 0 ? 0 : price.priceOutput;
  if (input === undefined || cached === undefined || output === undefined) return;
  const charge = new Amount(input).times(uncached)
    .plus(new Amount(cached).times(cachedInputTokens))
    .plus(new Amount(output).times(outputTokens)).div(1_000_000);
  return charge.toFixed();
}
