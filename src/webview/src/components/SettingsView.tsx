import { McpPanel } from "./settings/McpPanel";
import type { McpSettingsApi } from "../../../shared/mcpSettingsIpc";
import type { ConnectionPanelProps } from "../../../shared/extensionConnectionsIpc";
import type { WorkspaceInstructionProps } from "../../../shared/workspaceInstructionsIpc";
import { WorkspaceInstructionsPanel } from "./settings/workspaceInstructions/WorkspaceInstructionsPanel";
// 设置页内容区（导航在左侧设置侧栏 SettingsSidebar）：卡片行样式（标题 +
// 描述 + 右侧控件，行原语在 settings/rows）。常规（GeneralPanel）、外观（界面主题）、
// 模型服务（ModelsPanel 供应商管理）、关于（版本/平台）。主体宽度随窗口变化。
import { PluginContent } from "./PluginBoundary";
import { usePluginClients } from "../state/pluginClients";
import { useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import type { AppInfo, HarnessSettings, ModelConnectionResult, ModelInfo, ModelPrices, ProviderProfile, ThemeMode } from "../../../shared/ipc";
import logoUrl from "../../../../logo.svg";
import type { AppUpdateController } from "../state/useAppUpdates";
import type { SettingsController } from "../state/useSettings";
import { SettingsContent } from "./settings/SettingsContent";
import { GeneralPanel } from "./settings/GeneralPanel";
import { KeyboardShortcutsPanel } from "./settings/shortcuts/KeyboardShortcutsPanel";
import { PermissionsPanel } from "./settings/PermissionsPanel";
import { ModelsPanel } from "./settings/ModelsPanel";
import { useProviderEditor, type ProviderEditor } from "./settings/useProviderKeyDraft";
import { BrowserPanel } from "./settings/BrowserPanel";
import { ComputerPanel } from "./settings/ComputerPanel";
import { MemoryPanel } from "./settings/MemoryPanel";
import { SubagentsPanel } from "./settings/SubagentsPanel";
import { PluginsPanel } from "./settings/plugins/PluginsPanel";
import type { PluginCatalogApi } from "../../../shared/pluginCatalogIpc";
import type { SubagentSettingsApi } from "../../../shared/subagentIpc";
import type { MemoryIpcApi } from "../../../shared/memoryIpc";
import type { BrowserDataKind, BrowserDataResult } from "../../../shared/browserIpc";
import { SettingsRow } from "./settings/rows";
import { Select } from "./ui/Select";
import { Switch } from "./ui/Switch";
import { MarkdownView } from "./chat/MarkdownView";
import type { HarnessSettingsPatch, ModelConfigurationMutation } from "../../../shared/settingsPatch";
import {
  DARK_CODE_THEMES,
  DEFAULT_CODE_THEME_DARK,
  DEFAULT_CODE_THEME_LIGHT,
  LIGHT_CODE_THEMES,
} from "../../../shared/codeThemes";

import { SkillsPanel, type SkillsApi } from "./settings/SkillsPanel";
import { CommandsPanel, type CommandsApi } from "./settings/CommandsPanel";
import { HooksPanel, type HooksApi } from "./settings/HooksPanel";
import type { HookHistoryApi } from "../../../shared/hookHistoryIpc";
export type SettingsSection = "skills" | "commands" | "hooks" | "mcp" | "general" | "shortcuts" | "appearance" | "models" | "browser" | "computer" | "permissions" | "memory" | "instructions" | "subagents" | "plugins" | "about" | `plugin:${string}`;

const THEME_MODES: { id: ThemeMode; labelKey: string }[] = [
  { id: "system", labelKey: "settings.appearance.theme.system" },
  { id: "dark", labelKey: "settings.appearance.theme.dark" },
  { id: "light", labelKey: "settings.appearance.theme.light" },
];

/** 分区大标题（参考：设置名在主体区放大）。 */
const pageTitle = "mb-5 text-[22px] font-bold text-(--color-foreground-strong)";
/** 分组标题/描述。 */
const groupTitle = "text-[15px] font-semibold text-(--color-foreground-strong)";
const groupDesc = "mt-0.5 mb-2.5 text-(--color-muted)";

interface Props extends ConnectionPanelProps, WorkspaceInstructionProps {
  t: (key: string) => string;
  settings: HarnessSettings | null;
  readState?: SettingsController["readState"];
  onRetryRead?: () => void;
  providerEditor?: ProviderEditor;
  appInfo: AppInfo | null;
  updates?: AppUpdateController;
  /** 当前分区（由设置侧栏驱动）。 */
  section: SettingsSection;
  onPatchSettings: (patch: HarnessSettingsPatch) => void;
  /** 权限预审需要可传播的写入失败；缺省时沿用现有设置回调。 */
  onPatchPermissionSettings?: (patch: HarnessSettingsPatch) => Promise<void>;
  onPatchBrowserSettings?: (patch: HarnessSettingsPatch) => Promise<void>;
  onPatchComputerSettings?: (patch: HarnessSettingsPatch) => Promise<void>;
  onPatchMemorySettings?: (patch: HarnessSettingsPatch) => Promise<void>;
  skillsApi?: SkillsApi;
  onCreateSkill?: (target: string | null) => Promise<void>;
  commandsApi?: CommandsApi;
  hooksApi?: HooksApi;
  hookHistoryApi?: HookHistoryApi;
  hookSessionId?: string | null;
  memoryApi?: MemoryIpcApi;
  mcpApi?: McpSettingsApi;
  subagentApi?: SubagentSettingsApi;
  pluginCatalogApi?: PluginCatalogApi;
  /** 设置内部的能力导航（技能贡献 ↔ 插件页）；由拥有分区状态的外壳注入。 */
  onNavigateSection?: (section: "skills" | "plugins") => void;
  memoryWorkspace?: string;
  /** 当前会话的项目规则作用域；无会话时为空串。 */
  sessionId?: string;
  permissionWorkspace?: string;
  onClearBrowserData?: (kind: BrowserDataKind) => Promise<BrowserDataResult>;
  onSetTheme: (mode: ThemeMode) => void;
  /** API 密钥写入宿主安全存储；缺省 = 面板隐藏密钥保存。 */
  onSetApiKey?: (profileId: string, apiKey: string) => Promise<void>;
  /** 从供应商拉取模型清单；缺省 = 隐藏拉取钮。 */
  onFetchModels?: (profile: ProviderProfile) => Promise<ModelInfo[]>;
  /** 测试指定配置与模型，不改变当前会话选择。 */
  onTestConnection?: (profileId: string, modelId: string) => Promise<ModelConnectionResult>;
  /** 保存指定模型的每百万 token 单价。 */
  onSaveModelRates?: (profileId: string, modelId: string, prices: ModelPrices) => Promise<void>;
  onSaveModelConfiguration?: (mutation: ModelConfigurationMutation) => Promise<void>;
  /** 智能配置：按模型名称匹配内置模型清单；缺省 = 关闭自动填充。 */
  onMatchModel?: (profile: ProviderProfile, modelId: string) => Promise<ModelInfo | null>;
  /** 关于页「反馈问题」入口（缺省隐藏该行）。 */
  onFeedback?: () => void;
  /** 常规页「数据存储路径」当前值；空值 = 隐藏该卡片。 */
  dataRoot?: string | null;
  /** 常规页「选择文件夹」回调（宿主目录选择 + 数据迁移）。 */
  onChangeDataRoot?: () => void;
  /** 常规页「打开引导」回调；缺省 = 隐藏引导卡片。 */
  onOpenOnboarding?: () => void;
  /** 当前生效的界面主题（代码预览「当前生效」徽章用）。 */
  resolvedTheme?: "dark" | "light";
}

/** 字号步进框（12..20 px，失焦/回车提交并收窄）。 */
function FontSizeInput({
  value,
  onCommit,
  label,
}: {
  value: number;
  onCommit: (next: number) => void;
  label: string;
}): React.JSX.Element {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const commit = (): void => {
    const n = Number(draft);
    if (Number.isFinite(n) && draft.trim() !== "") onCommit(Math.min(20, Math.max(12, Math.round(n))));
    else setDraft(String(value));
  };
  return (
    <span className="flex h-8 items-center gap-1 rounded-md border border-(--color-border) bg-(--color-surface) px-2.5">
      <input
        value={draft}
        onChange={(event) => setDraft(event.target.value.replace(/[^0-9]/g, ""))}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
        }}
        inputMode="numeric"
        aria-label={label}
        className="w-8 bg-transparent text-right outline-none text-(--color-foreground)"
      />
      <span className="text-(--color-faint)">px</span>
    </span>
  );
}

/** 代码预览卡：真实 shiki 高亮（浅色/深色各锁定单主题槽，界面主题如何都正确）；
 *  浅色卡在暗色界面里套 .light-scope 重取浅色 token。 */
function CodePreviewCard({
  t,
  title,
  themeId,
  active,
  dark,
  lineNumbers,
}: {
  t: (key: string) => string;
  title: string;
  themeId: string;
  active: boolean;
  dark: boolean;
  lineNumbers: boolean;
}): React.JSX.Element {
  const sample = "```ts\nconst themePreview: ThemeConfig = {\n  surface: \"sidebar\",\n  accent: \"#339CFF\",\n};\n```";
  return (
    <div
      className={`overflow-hidden rounded-(--radius-pop) border bg-(--color-raised) ${
        active ? "border-(--color-accent)" : "border-(--color-border)"
      }`}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <span className="text-(--color-foreground-strong)">{title}</span>
        {active && (
          <span className="ml-auto rounded bg-(--color-selected) px-1.5 py-0.5 leading-none text-(--color-muted)">
            {t("settings.appearance.preview.current")}
          </span>
        )}
      </div>
      <div className={dark ? "dark" : "light-scope"}>
        <div className="mx-3 mb-3 [&_.msg-body_pre]:text-[12px] [&_code]:leading-relaxed">
          <MarkdownView source={sample} code={{ light: themeId, dark: themeId, lineNumbers }} />
        </div>
      </div>
      <div className="px-3 pb-2 font-mono text-(--color-faint)">{themeId}</div>
    </div>
  );
}

export function SettingsView({
  t, settings, readState, onRetryRead, providerEditor, appInfo, updates, section, onPatchSettings, onPatchPermissionSettings,
  onPatchBrowserSettings, onPatchComputerSettings, onPatchMemorySettings, skillsApi, onCreateSkill, commandsApi,
  hooksApi, hookHistoryApi, hookSessionId, memoryApi, mcpApi, subagentApi, pluginCatalogApi, onNavigateSection, memoryWorkspace,
  connectionsApi, connectionSessionId, connectionTarget, onConnectionRequest,
  instructionsApi, instructionSessionId,
  sessionId = "", permissionWorkspace = "",
  onClearBrowserData, onSetTheme, onSetApiKey, onFetchModels, onTestConnection, onSaveModelRates, onSaveModelConfiguration, onMatchModel,
  onFeedback, dataRoot, onChangeDataRoot, onOpenOnboarding, resolvedTheme,
}: Props): React.JSX.Element {
  const extension = usePluginClients().settings.find((slot) => section === "plugin:" + slot.key);
  const editor = useProviderEditor(settings?.profiles, providerEditor);
  return (
    <SettingsContent section={section} state={settings ? "ready" : readState ?? "loading"} onRetry={onRetryRead} t={t}>
      {extension && (
        <div className="mx-auto w-full max-w-[1000px]">
          <h1 className={`${pageTitle} wrap-anywhere`}>{t(extension.labelKey)}</h1>
          <PluginContent key={extension.key} t={t} render={extension.render} />
        </div>
      )}
      {section === "skills" && <SkillsPanel t={t} api={skillsApi} onCreate={onCreateSkill} onNavigateSection={onNavigateSection} />}
      {section === "commands" && <CommandsPanel t={t} api={commandsApi} />}
      {section === "hooks" && <HooksPanel t={t} api={hooksApi} hookHistoryApi={hookHistoryApi} hookSessionId={hookSessionId} />}
      {section === "mcp" && <McpPanel t={t} api={mcpApi} connectionsApi={connectionsApi}
        connectionSessionId={connectionSessionId} connectionTarget={connectionTarget}
        onConnectionRequest={onConnectionRequest} />}
      {section === "plugins" && <PluginsPanel t={t} api={pluginCatalogApi} onNavigateSection={onNavigateSection} />}
      {section === "subagents" && <SubagentsPanel t={t} api={subagentApi} />}
      {section === "memory" && <MemoryPanel t={t} settings={settings} api={memoryApi} initialWorkspace={memoryWorkspace} onPatchSettings={onPatchMemorySettings ?? onPatchSettings} />}
      {section === "instructions" && <WorkspaceInstructionsPanel t={t} instructionsApi={instructionsApi}
        instructionSessionId={instructionSessionId} />}
      {section === "browser" && <BrowserPanel t={t} settings={settings} onPatchSettings={onPatchBrowserSettings ?? onPatchSettings} onClearData={onClearBrowserData} />}
      {section === "computer" && <ComputerPanel t={t} settings={settings} onPatchSettings={onPatchComputerSettings ?? onPatchSettings} />}
      {section === "permissions" && (
        <PermissionsPanel
          t={t}
          sessionId={sessionId}
          workspaceRoot={permissionWorkspace}
          settings={settings}
          onPatchSettings={onPatchPermissionSettings ?? onPatchSettings}
        />
      )}
      {section === "general" && settings && (
        <GeneralPanel
          t={t}
          settings={settings}
          appInfo={appInfo}
          updates={updates}
          onPatchSettings={onPatchSettings}
          dataRoot={dataRoot}
          onChangeDataRoot={onChangeDataRoot}
          onOpenOnboarding={onOpenOnboarding}
        />
      )}
      {section === "shortcuts" && <KeyboardShortcutsPanel t={t} />}
      {section === "appearance" && settings && (
        <div className="mx-auto w-full max-w-[720px] space-y-7">
          <h1 className={pageTitle}>{t("settings.section.appearance")}</h1>

          {/* 界面设置 */}
          <section>
            <h2 className={groupTitle}>{t("settings.appearance.uiGroup")}</h2>
            <p className={groupDesc}>{t("settings.appearance.uiGroup.desc")}</p>
            <div className="divide-y divide-(--color-hairline) rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised)">
              <SettingsRow title={t("settings.appearance.theme")} desc={t("settings.appearance.theme.desc")}>
                <Select
                  value={settings.themeMode ?? "system"}
                  onChange={(value) => onSetTheme(value as ThemeMode)}
                  ariaLabel={t("settings.appearance.theme")}
                  options={THEME_MODES.map((mode) => ({ value: mode.id, label: t(mode.labelKey) }))}
                />
              </SettingsRow>
              <SettingsRow title={t("settings.appearance.fontSize")} desc={t("settings.appearance.fontSize.desc")}>
                <FontSizeInput
                  value={settings.uiFontSize ?? 14}
                  onCommit={(next) => onPatchSettings({ uiFontSize: next })}
                  label={t("settings.appearance.fontSize")}
                />
              </SettingsRow>
            </div>
          </section>

          {/* 代码设置 */}
          <section>
            <h2 className={groupTitle}>{t("settings.appearance.codeGroup")}</h2>
            <p className={groupDesc}>{t("settings.appearance.codeGroup.desc")}</p>
            <div className="divide-y divide-(--color-hairline) rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised)">
              <SettingsRow title={t("settings.appearance.codeThemeLight")} desc={t("settings.appearance.codeThemeLight.desc")}>
                <Select
                  value={settings.codeThemeLight ?? DEFAULT_CODE_THEME_LIGHT}
                  onChange={(value) => onPatchSettings({ codeThemeLight: value })}
                  ariaLabel={t("settings.appearance.codeThemeLight")}
                  options={LIGHT_CODE_THEMES.map((id) => ({ value: id, label: id }))}
                />
              </SettingsRow>
              <SettingsRow title={t("settings.appearance.codeThemeDark")} desc={t("settings.appearance.codeThemeDark.desc")}>
                <Select
                  value={settings.codeThemeDark ?? DEFAULT_CODE_THEME_DARK}
                  onChange={(value) => onPatchSettings({ codeThemeDark: value })}
                  ariaLabel={t("settings.appearance.codeThemeDark")}
                  options={DARK_CODE_THEMES.map((id) => ({ value: id, label: id }))}
                />
              </SettingsRow>
              <SettingsRow title={t("settings.appearance.lineNumbers")} desc={t("settings.appearance.lineNumbers.desc")}>
                <Switch
                  checked={settings.codeLineNumbers !== false}
                  onChange={(next) => onPatchSettings({ codeLineNumbers: next })}
                  label={t("settings.appearance.lineNumbers")}
                />
              </SettingsRow>
              <SettingsRow title={t("settings.appearance.wordWrap")} desc={t("settings.appearance.wordWrap.desc")}>
                <Switch
                  checked={settings.codeWordWrap === true}
                  onChange={(next) => onPatchSettings({ codeWordWrap: next })}
                  label={t("settings.appearance.wordWrap")}
                />
              </SettingsRow>
              <SettingsRow title={t("settings.appearance.codeFontSize")} desc={t("settings.appearance.codeFontSize.desc")}>
                <FontSizeInput
                  value={settings.codeFontSize ?? 14}
                  onCommit={(next) => onPatchSettings({ codeFontSize: next })}
                  label={t("settings.appearance.codeFontSize")}
                />
              </SettingsRow>
            </div>
          </section>

          {/* 代码预览（双主题作用域并排，当前界面主题打徽章） */}
          <section>
            <h2 className={groupTitle}>{t("settings.appearance.preview")}</h2>
            <p className={groupDesc}>{t("settings.appearance.preview.desc")}</p>
            <div className="grid grid-cols-2 gap-3">
              <CodePreviewCard
                t={t}
                title={t("settings.appearance.preview.light")}
                themeId={settings.codeThemeLight ?? DEFAULT_CODE_THEME_LIGHT}
                active={resolvedTheme === "light"}
                dark={false}
                lineNumbers={settings.codeLineNumbers !== false}
              />
              <CodePreviewCard
                t={t}
                title={t("settings.appearance.preview.dark")}
                themeId={settings.codeThemeDark ?? DEFAULT_CODE_THEME_DARK}
                active={resolvedTheme !== "light"}
                dark
                lineNumbers={settings.codeLineNumbers !== false}
              />
            </div>
          </section>
        </div>
      )}
      {section === "models" && settings && (
        <div className="mx-auto w-full max-w-[1000px]">
          <h1 className={pageTitle}>{t("settings.section.models")}</h1>
          <ModelsPanel
            t={t}
            settings={settings}
            providerEditor={editor}
            onPatchSettings={onPatchSettings}
            onSetApiKey={onSetApiKey}
            onFetchModels={onFetchModels}
            onTestConnection={onTestConnection}
            onSaveModelRates={onSaveModelRates}
            onSaveModelConfiguration={onSaveModelConfiguration}
            onMatchModel={onMatchModel}
          />
        </div>
      )}
      {section === "about" && (
        <div className="mx-auto flex w-full max-w-[720px] flex-col items-center pt-14">
          <img src={logoUrl} alt={t("app.name")} className="size-16 rounded-2xl shadow-(--shadow-card)" />
          <h1 className="mt-4 text-[18px] font-bold text-(--color-foreground-strong)">{t("app.name")}</h1>
          <span className="mt-2 rounded-full bg-(--color-selected) px-2 py-0.5 font-mono leading-relaxed text-(--color-muted)">
            v{appInfo?.version ?? "—"}
          </span>
          <p className="mt-3 text-(--color-muted)">{t("settings.about.desc")}</p>
          <div className="mt-8 w-full max-w-[420px] divide-y divide-(--color-hairline) rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised)">
            <SettingsRow title={t("settings.about.version")}>
              <span className="font-mono text-(--color-muted)">{appInfo?.version ?? "—"}</span>
            </SettingsRow>
            <SettingsRow title={t("settings.about.platform")}>
              <span className="font-mono text-(--color-muted)">{appInfo?.platform ?? "—"}</span>
            </SettingsRow>
            {onFeedback && (
              <button
                type="button"
                onClick={onFeedback}
                className="flex w-full items-center gap-4 px-4 py-3.5 text-left hover:bg-(--color-hover)"
              >
                <span className="min-w-0 flex-1 text-(--color-foreground-strong)">{t("titlebar.menu.feedback")}</span>
                <ExternalLink size={13} className="shrink-0 text-(--color-faint)" aria-hidden />
              </button>
            )}
          </div>
        </div>
      )}
    </SettingsContent>
  );
}
