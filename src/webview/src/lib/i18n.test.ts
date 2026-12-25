// 字典完整性：zh/en 键集必须一致（缺键静默回落英文会造成半翻译 UI）。
import { describe, expect, it } from "vitest";
import { createT, enUS, zhCN } from "./i18n";

describe("i18n dictionaries", () => {
  it("zh/en 键集完全一致", () => {
    expect(Object.keys(enUS).sort()).toEqual(Object.keys(zhCN).sort());
  });

  it("英文副本仅语言自称含中文", () => {
    const chineseKeys = Object.entries(enUS)
      .filter(([, value]) => /[\u4e00-\u9fff]/.test(value))
      .map(([key]) => key);
    expect(chineseKeys).toEqual(["settings.general.language.zh-CN"]);
    expect(enUS["settings.general.language.zh-CN"]).toBe("简体中文");
  });

  it.each([
    ["settings.general.language.system", "跟随系统", "Follow system"],
    ["settings.general.language.zh-CN", "简体中文", "简体中文"],
    ["settings.general.language.en-US", "English", "English"],
    ["settings.appearance.theme.system", "跟随系统", "Follow system"],
    ["settings.appearance.theme.dark", "深色", "Dark"],
    ["settings.appearance.theme.light", "浅色", "Light"],
  ])("pins the onboarding option copy for %s", (key, zh, en) => {
    expect(zhCN[key]).toBe(zh);
    expect(enUS[key]).toBe(en);
  });

  it.each([
    ["zh-CN", "几步完成基础配置，之后可随时在设置中修改。模型与 API 密钥可在设置中配置。"],
    ["en-US", "Basic setup takes a few steps — change it anytime in Settings. Models and API keys are configured there."],
  ])("pins the %s onboarding subtitle", (locale, expected) => {
    const dictionary = locale === "zh-CN" ? zhCN : enUS;
    expect(dictionary["onboarding.subtitle"]).toBe(expected);
  });

  it("工作区指令标题稳定，两种语言描述都指向 AGENTS.md", () => {
    expect(zhCN["settings.plugins.builtin.instructions"]).toBe("工作区指令");
    expect(enUS["settings.plugins.builtin.instructions"]).toBe("Workspace instructions");
    expect(zhCN["settings.plugins.builtin.instructions.desc"]).toBe(
      "新会话首次对话时注入工作区指令文件（默认 AGENTS.md，兼容旧文件 AGENT.md）。",
    );
    expect(enUS["settings.plugins.builtin.instructions.desc"]).toBe(
      "Inject the workspace instruction file (AGENTS.md by default; the legacy AGENT.md is still accepted) into the first chat of new sessions.",
    );
    expect(enUS["settings.plugins.builtin.instructions.desc"]).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it("产品名统一", () => {
    expect(createT("en-US")("app.name")).toBe("InnocenceHarness");
    expect(createT("zh-CN")("app.name")).toBe("InnocenceHarness");
  });
});
