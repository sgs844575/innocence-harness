import { describe, expect, it } from "vitest";

const EXPECTED_ZH =
  "当前是本地 Mock 模型（未配置真实 API）。我每次只回复这段提示，不会调用工具。\n\n" +
  "点输入框右侧的模型下拉，选「管理模型」：选择平台、填入 API 密钥并选好模型后，我才能真正干活。";
const EXPECTED_EN =
  "You are on the local Mock model (no real API configured). I only reply with this notice and never call tools.\n\n" +
  "Open the model dropdown at the right end of the composer and choose \"Manage models\": pick a platform, enter your API key and select a model. Only then can I do real work.";

type SelectMockGreeting = (locale: "zh-CN" | "en-US" | "", systemLocale?: string) => string;

const mod = await import("../src/index") as unknown as Record<string, unknown>;

describe("mock greeting", () => {
  it("exports the final Chinese greeting", async () => {
    expect(mod.MOCK_GREETING).toBe(EXPECTED_ZH);
  });

  it("exports the final English greeting", async () => {
    expect(mod.MOCK_GREETING_EN).toBe(EXPECTED_EN);
  });

  it("exports a callable locale selector", async () => {
    expect(typeof mod.selectMockGreeting, "selectMockGreeting 未导出").toBe("function");
  });

  const CASES = [
    ["en-US", undefined, EXPECTED_EN],
    ["zh-CN", undefined, EXPECTED_ZH],
    ["", "zh-CN", EXPECTED_ZH],
    ["", "en-US", EXPECTED_EN],
    ["", "zh-TW", EXPECTED_ZH],
    ["", "fr-FR", EXPECTED_EN],
    ["", undefined, EXPECTED_ZH],
    ["", "", EXPECTED_ZH],
    ["en-US", "zh-CN", EXPECTED_EN],
  ] as const;

  it.each(CASES)("selects the greeting for UI locale %s and system locale %s", async (locale, systemLocale, expected) => {
    const select = mod.selectMockGreeting as SelectMockGreeting | undefined;
    expect(typeof select, "selectMockGreeting 未导出").toBe("function");
    expect(select!(locale, systemLocale)).toBe(expected);
  });
});
