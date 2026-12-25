// @vitest-environment jsdom
// QA 守卫（F2-8/F2-9/F2-10/F2-11 测试侧）：真实字典下三处表面（首启弹窗、常规设置、
// 外观设置）的语言/主题选项逐字与互相对齐；设置「引导」行说明与首启实际三个下拉一致；
// 中文副标题保留改前句子为前缀；英文副本除语言自称外无 CJK。
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { HarnessSettings } from "../../../../shared/ipc";
import { createT, enUS, zhCN } from "../../lib/i18n";
import { OnboardingDialog } from "../onboarding/OnboardingDialog";
import { SettingsView } from "../SettingsView";
import { GeneralPanel } from "./GeneralPanel";

afterEach(cleanup);

const settings = {
  profiles: [],
  activeProfileId: "",
  activeModel: "",
  workspaceRoot: "",
  permissionMode: "ask",
  themeMode: "dark",
  uiFontSize: 14,
  codeFontSize: 14,
  codeThemeLight: "github-light-default",
  codeThemeDark: "github-dark-default",
  codeLineNumbers: true,
  codeWordWrap: false,
} as unknown as HarnessSettings;

const ZH_SUBTITLE_OLD = "几步完成基础配置，之后可随时在设置中修改。";

function openSelect(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

function optionTexts(values: string[]): string[] {
  return values.map((value) => {
    const option = screen.getAllByRole("button").find((button) => button.getAttribute("title") === value);
    expect(option, `缺少选项 ${value}`).toBeTruthy();
    return option!.textContent ?? "";
  });
}

function renderDialog(t: (key: string) => string) {
  return render(
    <OnboardingDialog t={t} settings={settings} onFinish={() => {}} onSkip={() => {}} />,
  );
}

function renderPanel(t: (key: string) => string) {
  return render(
    <GeneralPanel t={t} settings={settings} appInfo={null} onPatchSettings={() => {}} onOpenOnboarding={() => {}} />,
  );
}

function renderAppearance(t: (key: string) => string) {
  return render(
    <SettingsView
      t={t}
      settings={settings}
      appInfo={null}
      section="appearance"
      onPatchSettings={() => {}}
      onSetTheme={() => {}}
    />,
  );
}

describe("引导行说明与首启实际选项一致", () => {
  it.each([
    ["zh-CN", zhCN, ["语言", "主题", "权限"]],
    ["en-US", enUS, ["language", "theme", "permission"]],
  ] as const)("%s 设置引导行说明覆盖首启三个下拉", (locale, dict, concepts) => {
    const t = createT(locale);
    renderPanel(t);
    const desc = dict["settings.general.onboarding.desc"];
    expect(screen.getByText(desc)).toBeTruthy();
    for (const concept of concepts) expect(desc.toLowerCase()).toContain(concept.toLowerCase());
    cleanup();
    renderDialog(t);
    // 首启实际只有三个下拉：语言、主题、默认权限模式。
    for (const key of ["settings.general.language", "settings.appearance.theme", "settings.general.permission"]) {
      expect(screen.getByRole("button", { name: t(key) })).toBeTruthy();
    }
    expect(screen.getAllByRole("button").filter((b) => b.getAttribute("aria-label") === t("settings.general.language") || b.getAttribute("aria-label") === t("settings.appearance.theme") || b.getAttribute("aria-label") === t("settings.general.permission"))).toHaveLength(3);
  });
});

describe("三处表面选项互相对齐", () => {
  it.each(["zh-CN", "en-US"] as const)("%s 首启与设置页的语言/主题选项逐字相同", (locale) => {
    const t = createT(locale);
    renderDialog(t);
    openSelect(t("settings.general.language"));
    const dialogLang = optionTexts(["", "zh-CN", "en-US"]);
    cleanup();
    renderPanel(t);
    openSelect(t("settings.general.language"));
    expect(optionTexts(["", "zh-CN", "en-US"])).toEqual(dialogLang);
    cleanup();
    renderDialog(t);
    openSelect(t("settings.appearance.theme"));
    const dialogTheme = optionTexts(["system", "dark", "light"]);
    cleanup();
    renderAppearance(t);
    openSelect(t("settings.appearance.theme"));
    expect(optionTexts(["system", "dark", "light"])).toEqual(dialogTheme);
  });
});

describe("英文选项逐字与 CJK 白名单", () => {
  it("英文首启/常规/外观的语言与主题选项为终稿英文（语言自称除外）", () => {
    const t = createT("en-US");
    renderDialog(t);
    openSelect(t("settings.general.language"));
    expect(optionTexts(["", "zh-CN", "en-US"])).toEqual(["Follow system", "简体中文", "English"]);
    cleanup();
    renderDialog(t);
    openSelect(t("settings.appearance.theme"));
    expect(optionTexts(["system", "dark", "light"])).toEqual(["Follow system", "Dark", "Light"]);
    cleanup();
    renderPanel(t);
    openSelect(t("settings.general.language"));
    expect(optionTexts(["", "zh-CN", "en-US"])).toEqual(["Follow system", "简体中文", "English"]);
    cleanup();
    renderAppearance(t);
    openSelect(t("settings.appearance.theme"));
    expect(optionTexts(["system", "dark", "light"])).toEqual(["Follow system", "Dark", "Light"]);
  });

  it("英文下三处表面展开选项里唯一的 CJK 文本是语言自称", () => {
    const t = createT("en-US");
    const cjk = new Set<string>();
    const collect = () => {
      for (const button of screen.getAllByRole("button")) {
        const text = button.textContent ?? "";
        if (/[一-鿿]/.test(text)) cjk.add(text);
      }
    };
    renderDialog(t);
    openSelect(t("settings.general.language"));
    collect();
    cleanup();
    renderDialog(t);
    openSelect(t("settings.appearance.theme"));
    collect();
    cleanup();
    renderPanel(t);
    openSelect(t("settings.general.language"));
    collect();
    cleanup();
    renderAppearance(t);
    openSelect(t("settings.appearance.theme"));
    collect();
    expect([...cjk]).toEqual(["简体中文"]);
  });
});

describe("副标题终稿与改前前缀", () => {
  it("中文副标题逐字为终稿且保留改前句子为前缀", () => {
    const { container } = renderDialog(createT("zh-CN"));
    const subtitle = zhCN["onboarding.subtitle"];
    expect(subtitle.startsWith(ZH_SUBTITLE_OLD)).toBe(true);
    expect(container.textContent).toContain(subtitle);
  });

  it("英文副标题逐字为终稿", () => {
    const { container } = renderDialog(createT("en-US"));
    expect(container.textContent).toContain(enUS["onboarding.subtitle"]);
  });
});