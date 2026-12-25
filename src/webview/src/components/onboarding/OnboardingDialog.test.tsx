// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessSettings } from "../../../../shared/ipc";
import { createT } from "../../lib/i18n";
import { OnboardingDialog } from "./OnboardingDialog";

afterEach(cleanup);

const t = (key: string) => key;

const settings = {
  locale: "zh-CN",
  themeMode: "dark",
  permissionMode: "ask",
} as unknown as HarnessSettings;

function renderDialog(extra: Partial<Parameters<typeof OnboardingDialog>[0]> = {}) {
  return render(
    <OnboardingDialog t={t} settings={settings} onFinish={() => {}} onSkip={() => {}} {...extra} />,
  );
}

/** Radix Popover 触发器在 click 时开合（与 GeneralPanel 测试同一口径）。 */
function openSelect(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

function optionByValue(value: string): HTMLElement {
  const option = screen.getAllByRole("button").find((button) => button.getAttribute("title") === value);
  expect(option, `缺少选项 ${value}`).toBeTruthy();
  return option!;
}

describe("OnboardingDialog 渲染", () => {
  it("三个下拉与完成/跳过按钮齐全", () => {
    renderDialog();
    expect(screen.getByText("onboarding.title")).toBeTruthy();
    expect(screen.getByText("onboarding.subtitle")).toBeTruthy();
    expect(screen.getByRole("button", { name: "settings.general.language" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "settings.appearance.theme" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "settings.general.permission" })).toBeTruthy();
    // 遮罩与底栏跳过钮同名，底栏钮在 DOM 末尾。
    const skipButtons = screen.getAllByRole("button", { name: "onboarding.skip" });
    expect(skipButtons.length).toBe(2);
    expect(screen.getByRole("button", { name: "onboarding.finish" })).toBeTruthy();
  });

  it("草稿初值取当前设置", () => {
    renderDialog();
    expect(screen.getByRole("button", { name: "settings.general.language" }).textContent).toContain(
      "settings.general.language.zh-CN",
    );
    expect(screen.getByRole("button", { name: "settings.appearance.theme" }).textContent).toContain(
      "settings.appearance.theme.dark",
    );
    expect(screen.getByRole("button", { name: "settings.general.permission" }).textContent).toContain(
      "permission.mode.ask",
    );
  });
});

describe("OnboardingDialog 提交", () => {
  it("未改动时完成回传当前设置值", () => {
    const onFinish = vi.fn();
    renderDialog({ onFinish });
    fireEvent.click(screen.getByRole("button", { name: "onboarding.finish" }));
    expect(onFinish).toHaveBeenCalledWith({ locale: "zh-CN", themeMode: "dark", permissionMode: "ask" });
  });

  it("完成回传草稿改动", () => {
    const onFinish = vi.fn();
    renderDialog({ onFinish });
    openSelect("settings.general.language");
    fireEvent.click(optionByValue("en-US"));
    openSelect("settings.appearance.theme");
    fireEvent.click(optionByValue("light"));
    openSelect("settings.general.permission");
    fireEvent.click(screen.getByRole("button", { name: "permission.mode.full" }));
    fireEvent.click(screen.getByRole("button", { name: "onboarding.finish" }));
    expect(onFinish).toHaveBeenCalledWith({ locale: "en-US", themeMode: "light", permissionMode: "full" });
  });
});

describe("OnboardingDialog 跳过", () => {
  it("底栏跳过钮触发 onSkip", () => {
    const onSkip = vi.fn();
    renderDialog({ onSkip });
    const skipButtons = screen.getAllByRole("button", { name: "onboarding.skip" });
    fireEvent.click(skipButtons[skipButtons.length - 1]);
    expect(onSkip).toHaveBeenCalledTimes(1);
  });

  it("Esc 触发 onSkip", () => {
    const onSkip = vi.fn();
    renderDialog({ onSkip });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onSkip).toHaveBeenCalledTimes(1);
  });

  it("遮罩点击触发 onSkip", () => {
    const onSkip = vi.fn();
    renderDialog({ onSkip });
    fireEvent.click(screen.getAllByRole("button", { name: "onboarding.skip" })[0]);
    expect(onSkip).toHaveBeenCalledTimes(1);
  });
});

describe("OnboardingDialog 真实字典文案", () => {
  it("英文界面的语言与主题选项无意外中文", () => {
    const tEn = createT("en-US");
    renderDialog({ t: tEn, settings: { ...settings, locale: "en-US" } });

    openSelect(tEn("settings.general.language"));
    // D4：语言自称在英文副本保留中文，单独钉值；其余选项不得含 CJK。
    expect(optionByValue("zh-CN").textContent).toBe("简体中文");
    for (const value of ["", "en-US"]) {
      expect(optionByValue(value).textContent).not.toMatch(/[\u4e00-\u9fff]/);
    }
    fireEvent.click(optionByValue("en-US"));

    openSelect(tEn("settings.appearance.theme"));
    for (const value of ["system", "dark", "light"]) {
      expect(optionByValue(value).textContent).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it("中文界面的语言与主题选项保持原值", () => {
    const tZh = createT("zh-CN");
    renderDialog({ t: tZh, settings: { ...settings, locale: "zh-CN" } });

    openSelect(tZh("settings.general.language"));
    expect(["", "zh-CN", "en-US"].map((value) => optionByValue(value).textContent)).toEqual([
      "跟随系统",
      "简体中文",
      "English",
    ]);
    fireEvent.click(optionByValue("zh-CN"));

    openSelect(tZh("settings.appearance.theme"));
    expect(["system", "dark", "light"].map((value) => optionByValue(value).textContent)).toEqual([
      "跟随系统",
      "深色",
      "浅色",
    ]);
  });

  it.each([
    ["zh-CN", "几步完成基础配置，之后可随时在设置中修改。模型与 API 密钥可在设置中配置。"],
    ["en-US", "Basic setup takes a few steps — change it anytime in Settings. Models and API keys are configured there."],
  ] as const)("%s 界面显示副标题终稿", (locale, expected) => {
    const { container } = renderDialog({ t: createT(locale), settings: { ...settings, locale } });
    expect(container.textContent).toContain(expected);
  });
});
