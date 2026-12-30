import { createContext, useContext } from "react";
import type { HarnessSettings } from "../../../../../shared/ipc";

type RateStatus = "free" | "priced" | "missing";
export const ActiveRateContext = createContext<RateStatus | undefined>(undefined);

export function useActiveRates() {
  return useContext(ActiveRateContext);
}

/** 仅供提示当前会话选中的模型单价。实际发出的每一步仍由宿主独立核价。 */
export function activeRates(settings?: HarnessSettings | null): RateStatus | undefined {
  if (!settings?.activeProfileId || !settings.activeModel) return;
  const profiles = settings.profiles.filter((profile) => profile.id === settings.activeProfileId);
  if (profiles.length !== 1 || !profiles[0].enabled) return;
  const matches = profiles[0].models.filter((model) => model.id === settings.activeModel);
  if (matches.length !== 1) return;
  const { priceInput, priceCachedInput, priceOutput } = matches[0];
  const rates = [priceInput, priceCachedInput, priceOutput];
  if (rates.some((value) => value == null || !Number.isFinite(value) || value < 0)) return "missing";
  return rates.every((value) => value === 0) ? "free" : "priced";
}
