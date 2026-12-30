import { expect, it } from "vitest";
import type { HarnessSettings, ModelInfo, ProviderProfile } from "../../../../../shared/ipc";
import { activeRates } from "./activeRates";

const zero: ModelInfo = {
  id: "same", name: "Model", source: "manual", priceInput: 0, priceOutput: 0, priceCachedInput: 0,
};
function settings(): HarnessSettings {
  const first = {
    id: "first", name: "First", enabled: true, apiKey: "", baseURL: "", models: [{ ...zero }],
  } as ProviderProfile;
  return {
    activeProfileId: first.id, activeModel: zero.id, workspaceRoot: "", permissionMode: "ask",
    profiles: [first, { ...first, id: "second", models: [{ ...zero, priceOutput: 3 }] }],
  };
}

it("只有三项单价明确为零时提示零价，价格缺失不作零价解释", () => {
  const current = settings();
  expect(activeRates(current)).toBe("free");
  delete current.profiles[0].models[0].priceCachedInput;
  expect(activeRates(current)).toBe("missing");
  current.activeProfileId = "second";
  expect(activeRates(current)).toBe("priced");
  current.profiles[1].models[0].priceInput = Infinity;
  expect(activeRates(current)).toBe("missing");
});

it("模型和服务标识必须都唯一，禁用或未知模型不承诺费用", () => {
  const current = settings();
  expect(activeRates(null)).toBeUndefined();
  expect(activeRates({ ...current, activeModel: "other" })).toBeUndefined();
  const [first] = current.profiles;
  expect(activeRates({ ...current, profiles: [first, first] })).toBeUndefined();
  expect(activeRates({ ...current, profiles: [{ ...first, enabled: false }] })).toBeUndefined();
  first.models.push({ ...zero });
  expect(activeRates(current)).toBeUndefined();
});
