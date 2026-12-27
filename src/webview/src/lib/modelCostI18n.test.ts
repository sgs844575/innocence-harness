import { describe, expect, it } from "vitest";
import { modelCostEn, modelCostZh } from "./modelCostI18n";

describe("model cost presentation copy", () => {
  it("中英文费用文案键集一致", () => {
    expect(Object.keys(modelCostZh).sort()).toEqual(Object.keys(modelCostEn).sort());
  });

  it("保留签收原型的会话估算、轮估算、覆盖比例、缺价和缺量口径", () => {
    expect(modelCostZh["cost.session"]).toBe("会话估算");
    expect(modelCostEn["cost.session"]).toBe("Estimated session cost");
    expect(modelCostZh["cost.turn"]).toBe("本轮估算");
    expect(modelCostEn["cost.turn"]).toBe("Estimated turn cost");
    expect(modelCostZh["cost.partial"]).toBe("已计价 {priced}/{total} 轮");
    expect(modelCostEn["cost.partial"]).toBe("{priced}/{total} turns priced");
    expect(modelCostZh["cost.ratesNotSet"]).toBe("未设置单价");
    expect(modelCostEn["cost.ratesNotSet"]).toBe("Rates not set");
    expect(modelCostZh["cost.usageUnavailable"]).toBe("用量不可用");
    expect(modelCostEn["cost.usageUnavailable"]).toBe("Usage unavailable");
    expect(modelCostZh["cost.modelMissing"]).toBe("未记录模型");
    expect(modelCostEn["cost.modelMissing"]).toBe("Model not recorded");
  });
});
