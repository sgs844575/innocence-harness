// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessSettings, ModelConnectionResult } from "../../../shared/ipc";
import type { HarnessSettingsPatch } from "../../../shared/settingsPatch";
import { createT } from "../lib/i18n";
import { SettingsView } from "./SettingsView";

const projectRules = vi.hoisted(() => vi.fn());
const modelsPanel = vi.hoisted(() => vi.fn());
vi.mock("./settings/ModelsPanel", () => ({
  ModelsPanel: (props: Record<string, unknown>) => {
    modelsPanel(props);
    return <section data-testid="models-panel" />;
  },
}));
vi.mock("./settings/PermissionsPanel", () => ({
  PermissionsPanel: (props: Record<string, unknown>) => {
    projectRules(props);
    return (
      <section
        data-testid="permissions-panel"
        data-session-id={String(props.sessionId ?? "missing")}
        data-workspace-root={String(props.workspaceRoot ?? "missing")}
        data-has-settings={String(props.settings !== undefined && props.settings !== null)}
        data-has-patch={String(props.onPatchSettings !== undefined)}
      >
        <span>mock project rules</span>
      </section>
    );
  },
}));
afterEach(cleanup);
beforeEach(() => {
  projectRules.mockClear();
  modelsPanel.mockClear();
});

const t = (key: string) => key;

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

function renderAppearance(extra: Partial<Parameters<typeof SettingsView>[0]> = {}) {
  return render(
    <SettingsView
      t={t}
      settings={settings}
      appInfo={null}
      section="appearance"
      onPatchSettings={() => {}}
      onSetTheme={() => {}}
      {...extra}
    />,
  );
}

function openSelect(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

it("工作区指令按会话读取，有效身份只传编号与创建时间，不等待全局设置", async () => {
  const chat = { sessionId: "chat-a", createdAt: 3, title: "Release" };
  const readInstructions = vi.fn(async () => ({ state: "unstarted" as const }));
  renderAppearance({
    section: "instructions", t: createT("zh-CN"), settings: null,
    instructionSessionId: chat.sessionId,
    instructionsApi: {
      instructionSessions: async () => [chat], readInstructions, instructionSources: vi.fn(),
      pickInstructionFile: vi.fn(), previewInstructionImport: vi.fn(), decideInstructionImport: vi.fn(),
    },
  });
  await screen.findByText("会话尚未开始");
  expect(readInstructions).toHaveBeenCalledExactlyOnceWith({ sessionId: chat.sessionId, createdAt: 3 }, "actual");
  expect(screen.getByRole("heading", { name: "工作区指令" })).toBeVisible();
});

function optionByValue(value: string): HTMLElement {
  const option = screen.getAllByRole("button").find((button) => button.getAttribute("title") === value);
  expect(option, `缺少选项 ${value}`).toBeTruthy();
  return option!;
}

describe("SettingsView 权限与安全", () => {
  it("G-09a 把完整设置和现有补丁回调传给权限面板，G-04 会话作用域不变", () => {
    const onPatchSettings = vi.fn<(patch: HarnessSettingsPatch) => void>();
    render(
      <SettingsView
        t={createT("zh-CN")}
        settings={{ ...settings, permissionClassifier: true }}
        appInfo={null}
        section="permissions"
        sessionId="session-a"
        permissionWorkspace="D:/Projects/alpha"
        onPatchSettings={onPatchSettings}
        onSetTheme={() => {}}
      />,
    );
    const panel = screen.getByTestId("permissions-panel");
    expect(panel).toHaveAttribute("data-session-id", "session-a");
    expect(panel).toHaveAttribute("data-workspace-root", "D:/Projects/alpha");
    expect(panel).toHaveAttribute("data-has-settings", "true");
    expect(panel).toHaveAttribute("data-has-patch", "true");
    expect(projectRules).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "session-a",
      workspaceRoot: "D:/Projects/alpha",
      settings: expect.objectContaining({ permissionClassifier: true }),
      onPatchSettings,
    }));
  });

  it("G-09a 优先把可传播写入失败的异步回调传给权限面板", () => {
    const onPatchSettings = vi.fn<(patch: HarnessSettingsPatch) => void>();
    const onPatchPermissionSettings = vi.fn<(patch: HarnessSettingsPatch) => Promise<void>>(async () => {});
    render(
      <SettingsView
        t={createT("zh-CN")}
        settings={settings}
        appInfo={null}
        section="permissions"
        sessionId="session-a"
        permissionWorkspace="D:/Projects/alpha"
        onPatchSettings={onPatchSettings}
        onPatchPermissionSettings={onPatchPermissionSettings}
        onSetTheme={() => {}}
      />,
    );
    expect(screen.getByTestId("permissions-panel")).toHaveAttribute("data-has-patch", "true");
    expect(projectRules).toHaveBeenCalledWith(expect.objectContaining({ onPatchSettings: onPatchPermissionSettings }));
    expect(projectRules).not.toHaveBeenCalledWith(expect.objectContaining({ onPatchSettings }));
  });

  it("按会话 id 绑定权限分区，不回落到全局工作区", () => {
    render(
      <SettingsView
        t={t}
        settings={settings}
        appInfo={null}
        section={"permissions" as Parameters<typeof SettingsView>[0]["section"]}
        sessionId="session-a"
        permissionWorkspace="D:/Projects/alpha"
        onPatchSettings={() => {}}
        onSetTheme={() => {}}
      />,
    );
    const panel = screen.getByTestId("permissions-panel");
    expect(panel).toHaveAttribute("data-session-id", "session-a");
    expect(panel).toHaveAttribute("data-workspace-root", "D:/Projects/alpha");
    expect(projectRules).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-a", t }));
  });

  it("无项目会话传空 id 与空根，显示无项目状态", () => {
    render(
      <SettingsView
        t={t}
        settings={settings}
        appInfo={null}
        section={"permissions" as Parameters<typeof SettingsView>[0]["section"]}
        sessionId=""
        permissionWorkspace=""
        onPatchSettings={() => {}}
        onSetTheme={() => {}}
      />,
    );
    const panel = screen.getByTestId("permissions-panel");
    expect(panel).toHaveAttribute("data-session-id", "");
    expect(panel).toHaveAttribute("data-workspace-root", "");
  });
});

describe("SettingsView 外观分区", () => {
  it("界面设置/代码设置/代码预览三组齐全，主题与字号控件在", () => {
    renderAppearance();
    expect(screen.getByText("settings.appearance.uiGroup")).toBeTruthy();
    expect(screen.getByText("settings.appearance.codeGroup")).toBeTruthy();
    expect(screen.getByText("settings.appearance.preview")).toBeTruthy();
    expect(screen.getByRole("button", { name: "settings.appearance.theme" })).toBeTruthy();
    expect(screen.getByLabelText("settings.appearance.fontSize")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "settings.appearance.lineNumbers" })).toBeTruthy();
  });

  it("关闭行号/开启换行走补丁", () => {
    const onPatchSettings = vi.fn();
    renderAppearance({ onPatchSettings });
    fireEvent.click(screen.getByRole("switch", { name: "settings.appearance.lineNumbers" }));
    expect(onPatchSettings).toHaveBeenCalledWith({ codeLineNumbers: false });
    fireEvent.click(screen.getByRole("switch", { name: "settings.appearance.wordWrap" }));
    expect(onPatchSettings).toHaveBeenCalledWith({ codeWordWrap: true });
  });

  it("字号提交收窄到 12..20", () => {
    const onPatchSettings = vi.fn();
    renderAppearance({ onPatchSettings });
    const input = screen.getByLabelText("settings.appearance.fontSize");
    fireEvent.change(input, { target: { value: "30" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onPatchSettings).toHaveBeenCalledWith({ uiFontSize: 20 });
  });

  it("浅色主题下浅色预览带「当前生效」徽章", () => {
    renderAppearance({ resolvedTheme: "light" });
    expect(screen.getByText("settings.appearance.preview.current")).toBeTruthy();
  });
});

describe("SettingsView G-03a 模型分区", () => {
  const modelSettings = {
    ...settings,
    profiles: [{
      id: "p1", name: "Provider A", kind: "openai", apiKey: "key", baseURL: "https://example.invalid/v1", enabled: true,
      models: [{ id: "model-a", name: "Model A", source: "manual" as const }],
    }],
    activeProfileId: "p1",
    activeModel: "model-a",
  } as HarnessSettings;

  it("把可选连接测试与单价保存回调原样转交 ModelsPanel，拉取契约不变", async () => {
    const onTestConnection = vi.fn(async (): Promise<ModelConnectionResult> => ({ ok: true, modelId: "model-a", latencyMs: 8 }));
    const onSaveModelRates = vi.fn(async (_profileId: string, _modelId: string, _prices: { priceInput?: number }) => {});
    const onFetchModels = vi.fn(async () => modelSettings.profiles[0]!.models);
    render(
      <SettingsView
        t={t}
        settings={modelSettings}
        appInfo={null}
        section="models"
        onPatchSettings={() => {}}
        onSetTheme={() => {}}
        onTestConnection={onTestConnection}
        onSaveModelRates={onSaveModelRates}
        onFetchModels={onFetchModels}
      />,
    );

    expect(screen.getByTestId("models-panel")).toBeInTheDocument();
    expect(modelsPanel).toHaveBeenCalledWith(expect.objectContaining({
      t,
      settings: modelSettings,
      onTestConnection,
      onSaveModelRates,
      onFetchModels,
    }));
  });

  it("未提供新回调时保持模型面板可选能力缺省", () => {
    render(
      <SettingsView
        t={t}
        settings={modelSettings}
        appInfo={null}
        section="models"
        onPatchSettings={() => {}}
        onSetTheme={() => {}}
      />,
    );
    expect(modelsPanel).toHaveBeenCalledWith(expect.objectContaining({
      onTestConnection: undefined,
      onSaveModelRates: undefined,
    }));
  });
});

describe("SettingsView 主题选项字典", () => {
  it("英文界面的全部主题选项不含中文", () => {
    const tEn = createT("en-US");
    renderAppearance({ t: tEn });
    openSelect(tEn("settings.appearance.theme"));
    for (const value of ["system", "dark", "light"]) {
      expect(optionByValue(value).textContent).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it("中文界面的主题选项保持原值", () => {
    const tZh = createT("zh-CN");
    renderAppearance({ t: tZh });
    openSelect(tZh("settings.appearance.theme"));
    expect(["system", "dark", "light"].map((value) => optionByValue(value).textContent)).toEqual([
      "跟随系统",
      "深色",
      "浅色",
    ]);
  });
});
