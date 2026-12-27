import { describe, expect, it } from "vitest";
import { modelConnectionEn, modelConnectionZh } from "./modelConnectionI18n";

describe("model connection presentation copy", () => {
  it("中英文模型连接与单价文案键集一致", () => {
    expect(Object.keys(modelConnectionZh).sort()).toEqual(Object.keys(modelConnectionEn).sort());
  });

  it("英文文案不含中文，不包含模拟成功或真实服务名称", () => {
    for (const [key, value] of Object.entries(modelConnectionEn)) {
      expect(value, key).not.toMatch(/[\u4e00-\u9fff]/);
      expect(value, key).not.toMatch(/模拟|Local Mock|DeepSeek|OpenAI|智谱/i);
    }
  });

  it("保留签收稿的费用披露、成功模型与往返耗时、独立测试目标", () => {
    expect(modelConnectionZh["settings.models.test.notice"]).toBe("将发送一次测试请求，可能产生费用。");
    expect(modelConnectionEn["settings.models.test.notice"]).toBe("Sends one test request. Charges may apply.");
    expect(modelConnectionZh["settings.models.test.model"]).toBe("测试模型");
    expect(modelConnectionEn["settings.models.test.model"]).toBe("Test model");
    expect(modelConnectionZh["settings.models.test.success"]).toBe("连接成功");
    expect(modelConnectionEn["settings.models.test.success"]).toBe("Connection succeeded");
    expect(modelConnectionZh["settings.models.test.successDetail"]).toBe("{model} · 往返耗时 {ms} 毫秒");
    expect(modelConnectionEn["settings.models.test.successDetail"]).toBe("{model} · round trip {ms} ms");
  });

  it("覆盖契约全部失败码，密钥、端点、模型、格式与超时可读", () => {
    const copy = [
      ["settings.models.test.missingUrl.title", ["缺少 API 地址", "API address missing"]],
      ["settings.models.test.missingKey.title", ["缺少 API 密钥", "API key missing"]],
      ["settings.models.test.missingModel.title", ["缺少模型", "No model to test"]],
      ["settings.models.test.auth.title", ["认证失败", "Authentication failed"]],
      ["settings.models.test.unreachable.title", ["无法连接到服务", "Could not reach the service"]],
      ["settings.models.test.model.title", ["模型不存在", "Model not found"]],
      ["settings.models.test.format.title", ["响应格式不匹配", "Response format mismatch"]],
      ["settings.models.test.timeout.title", ["测试超时", "Connection test timed out"]],
      ["settings.models.test.unsupported.title", ["不支持测试连接", "Connection testing is not supported"]],
      ["settings.models.test.generic.title", ["测试失败", "Test failed"]],
    ] as const;
    for (const [key, [zh, en]] of copy) {
      expect(modelConnectionZh[key], key).toBe(zh);
      expect(modelConnectionEn[key], key).toBe(en);
    }
    const detailKeys = [
      "settings.models.test.missingUrl.detail",
      "settings.models.test.missingKey.detail",
      "settings.models.test.missingModel.detail",
      "settings.models.test.auth.detail",
      "settings.models.test.unreachable.detail",
      "settings.models.test.model.detail",
      "settings.models.test.format.detail",
      "settings.models.test.timeout.detail",
      "settings.models.test.unsupported.detail",
      "settings.models.test.generic.detail",
    ] as const;
    for (const key of detailKeys) {
      expect(modelConnectionZh[key], key).toBeTruthy();
      expect(modelConnectionEn[key], key).toBeTruthy();
    }
  });

  it("单价以每百万 token 为单位，零价、空白、清除和非法输入口径明确", () => {
    expect(modelConnectionZh["settings.models.rates.unit"]).toBe("每百万 token");
    expect(modelConnectionEn["settings.models.rates.unit"]).toBe("per million tokens");
    expect(modelConnectionZh["settings.models.rates.hint"]).toContain("填 0");
    expect(modelConnectionEn["settings.models.rates.hint"]).toContain("Enter 0");
    expect(modelConnectionZh["settings.models.rates.clear"]).toBe("清除单价");
    expect(modelConnectionEn["settings.models.rates.clear"]).toBe("Clear rates");
    expect(modelConnectionZh["settings.models.rates.invalid"]).toBe("请输入不小于 0 的有效数字。");
    expect(modelConnectionEn["settings.models.rates.invalid"]).toBe("Enter a valid number 0 or greater.");
    expect(modelConnectionZh["settings.models.rates.unset"]).toBe("未设置单价");
    expect(modelConnectionEn["settings.models.rates.unset"]).toBe("Rates not set");
    expect(modelConnectionZh["settings.models.dialog.rates"]).toBe("单价（可选）");
    expect(modelConnectionEn["settings.models.dialog.rates"]).toBe("Rates (optional)");
  });

  it("拉取失败只使用通用本地化提示并允许重试", () => {
    expect(modelConnectionZh["settings.models.fetch.failed"]).toBe("拉取模型失败");
    expect(modelConnectionEn["settings.models.fetch.failed"]).toBe("Could not fetch models");
    expect(modelConnectionZh["settings.models.fetch.failedDetail"]).toBe("无法获取模型列表。请检查 API 地址和密钥后重试。");
    expect(modelConnectionEn["settings.models.fetch.failedDetail"]).toBe("Could not get the model list. Check the API address and key, then try again.");
    expect(modelConnectionZh["settings.models.fetch.retry"]).toBe("重试");
    expect(modelConnectionEn["settings.models.fetch.retry"]).toBe("Retry");
  });
});
