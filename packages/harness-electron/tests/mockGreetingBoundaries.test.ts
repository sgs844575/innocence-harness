// QA 边界守卫：selectMockGreeting 的系统语言大小写/区域变体与 falsy 非字符串回落。
// 契约内系统语言是字符串（宿主 app.getLocale()）；大小写与区域后缀不得改变回落方向。
import { describe, expect, it } from "vitest";
import { MOCK_GREETING, MOCK_GREETING_EN, selectMockGreeting } from "../src";

describe("selectMockGreeting system-locale boundaries", () => {
  const ZH_VARIANTS = ["zh-cn", "ZH-cn", "zh-Hans-CN", "ZH-Hans-CN", "zh"] as const;
  it.each(ZH_VARIANTS)("treats system locale %s as Chinese when the UI follows the system", (systemLocale) => {
    expect(selectMockGreeting("", systemLocale)).toBe(MOCK_GREETING);
  });

  const EN_VARIANTS = ["en-us", "EN-US", "en-GB", "fr-FR"] as const;
  it.each(EN_VARIANTS)("treats system locale %s as English when the UI follows the system", (systemLocale) => {
    expect(selectMockGreeting("", systemLocale)).toBe(MOCK_GREETING_EN);
  });

  // 宿主未提供（undefined）与空串同义：回落中文；null 属契约外 falsy，同样不得抛错。
  const FALSY = [undefined, null, ""] as const;
  it.each(FALSY)("falls back to Chinese for falsy system locale %s", (systemLocale) => {
    expect(selectMockGreeting("", systemLocale as string | undefined)).toBe(MOCK_GREETING);
  });

  it("keeps the UI locale ahead of any system-locale variant", () => {
    expect(selectMockGreeting("en-US", "zh-Hans-CN")).toBe(MOCK_GREETING_EN);
    expect(selectMockGreeting("zh-CN", "EN-US")).toBe(MOCK_GREETING);
  });
});