import { describe, expect, it } from "vitest";
import { enUS, zhCN } from "../webview/src/lib/i18n";

const mod = await import("@innocenceharness/harness-electron") as unknown as Record<string, unknown>;

describe("mock greeting dictionary copy", () => {
  it("points the Chinese greeting at the real manage-models label", async () => {
    const greeting = mod.MOCK_GREETING as string | undefined;
    expect(typeof greeting, "MOCK_GREETING 未导出").toBe("string");
    expect(greeting!).toContain(`「${zhCN["composer.manageModels"]}」`);
  });

  it("points the English greeting at the real manage-models label", async () => {
    const greeting = mod.MOCK_GREETING_EN as string | undefined;
    expect(typeof greeting, "MOCK_GREETING_EN 未导出").toBe("string");
    expect(greeting!).toContain(`"${enUS["composer.manageModels"]}"`);
  });

  it("keeps both manage-models dictionary keys present and translated", () => {
    const key = "composer.manageModels";
    for (const [language, dictionary] of [["zh", zhCN], ["en", enUS]] as const) {
      expect(Object.hasOwn(dictionary, key), `${language} ${key}`).toBe(true);
      expect(dictionary[key], `${language} ${key}`).not.toBe(key);
    }
  });

  // F5-5：描述须与 provider-mock 每轮返回同一段提示的行为一致（R-06 订正）。
  it("describes the per-turn repeat behaviour in Chinese, not the old verbatim wording", () => {
    const greeting = mod.MOCK_GREETING as string;
    expect(greeting).toContain("我每次只回复这段提示");
    expect(greeting).not.toContain("我只会原样回复");
  });

  it("describes the per-turn repeat behaviour in English", () => {
    const greeting = mod.MOCK_GREETING_EN as string;
    expect(greeting).toContain("I only reply with this notice and never call tools.");
  });

  it("no longer points at the indirect gear entry in either language", () => {
    expect(mod.MOCK_GREETING as string).not.toContain("左下角齿轮");
    expect(mod.MOCK_GREETING_EN as string).not.toContain("gear");
  });
});
