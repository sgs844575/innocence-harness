import type { ModelPrices } from "../../../../shared/ipc";

export const RATE_FIELDS = [
  { key: "priceInput", label: "settings.models.rates.input" },
  { key: "priceCachedInput", label: "settings.models.rates.cached" },
  { key: "priceOutput", label: "settings.models.rates.output" },
] as const;

export type RateField = (typeof RATE_FIELDS)[number]["key"];
export type RateValues = Record<RateField, string>;

export function initialRateValue(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

export function parseRates(values: RateValues): { prices: ModelPrices; invalid: RateField | null } {
  const prices: ModelPrices = {};
  for (const { key } of RATE_FIELDS) {
    const text = values[key].trim();
    if (text === "") continue;
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0 || !/^\+?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i.test(text)) {
      return { prices, invalid: key };
    }
    prices[key] = value;
  }
  return { prices, invalid: null };
}
