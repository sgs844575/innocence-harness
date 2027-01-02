// @vitest-environment jsdom
// QA 独立验证（G-17 · 第二轮）：F-3 推广——本特性其余弹窗也在 React
// StrictMode（main.tsx 常开）下渲染并交互。二次挂载不得吞掉发现读取、
// 导入提交、卸载确认与校验详情；忙锁在失败后必须解锁。
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import type { InstalledPlugin, PluginCatalogApi, PluginSettingsSnapshot } from "../../../../../shared/pluginCatalogIpc";
import type { SkillValidationRow } from "../../../../../shared/skillSettingsIpc";
import type { SkillsApi } from "../SkillsPanel";
import { SkillImportDialog } from "../SkillsDialogs";
import { SkillValidationDialog } from "../SkillValidationDialog";
import { PluginsPanel } from "./PluginsPanel";
import { createT } from "../../../lib/i18n";

afterEach(cleanup);
const t = createT("en-US");
const skillLabel = (key: string) => t(`settings.skills.${key}`);

const installed: InstalledPlugin = {
  id: "installed-test", name: "helper", title: "Helper", description: "Review changes", version: "1.0", format: "bundle",
  components: ["skills"], unsupported: [], installable: true, source: { url: "https://git.example.org/team/plugins.git", path: "." },
  commit: "a".repeat(40), installedAt: "2027-01-01", manifest: { chosen: "plugin.json", candidates: ["plugin.json"], ignored: [] },
  loadable: [{ kind: "skill", file: "skills/review/SKILL.md", invocation: "/review" }], skipped: [],
};

describe("QA F-3 feature dialogs survive StrictMode effect replay", () => {
  it("SkillImportDialog discovers rows and imports after the double mount", async () => {
    const skill = { name: "sample", description: "Example", sourceDir: "/source/sample", origin: "external", imported: false };
    const api = { skillSettingsDiscover: vi.fn(async () => [skill]), skillSettingsImport: vi.fn(async () => {}) } as unknown as SkillsApi;
    const onClose = vi.fn();
    render(<StrictMode><SkillImportDialog api={api} target={null} spaces={[]} label={skillLabel} onClose={onClose} /></StrictMode>);
    fireEvent.click(await screen.findByRole("checkbox", { name: /sample/ }));
    fireEvent.click(screen.getByRole("button", { name: t("settings.skills.import") }));
    await waitFor(() => expect(api.skillSettingsImport).toHaveBeenCalledWith(null, "/source/sample"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(api.skillSettingsDiscover).toHaveBeenCalled();
  });

  it("SkillImportDialog unlocks after a StrictMode import failure and allows a retry", async () => {
    const skill = { name: "sample", description: "Example", sourceDir: "/source/sample", origin: "external", imported: false };
    const api = {
      skillSettingsDiscover: vi.fn(async () => [skill]),
      skillSettingsImport: vi.fn().mockRejectedValueOnce(new Error("import failed")).mockResolvedValue(undefined),
    } as unknown as SkillsApi;
    render(<StrictMode><SkillImportDialog api={api} target={null} spaces={[]} label={skillLabel} onClose={vi.fn()} /></StrictMode>);
    fireEvent.click(await screen.findByRole("checkbox", { name: /sample/ }));
    fireEvent.click(screen.getByRole("button", { name: t("settings.skills.import") }));
    expect(await screen.findByRole("alert")).toHaveTextContent(skillLabel("actionFailed"));
    expect(screen.getByRole("alert")).not.toHaveTextContent("import failed");
    await waitFor(() => expect(screen.getByRole("button", { name: t("settings.skills.import") })).not.toBeDisabled());
    // 失败后行保持选中、按钮解锁；直接重试即可第二次提交。
    fireEvent.click(screen.getByRole("button", { name: t("settings.skills.import") }));
    await waitFor(() => expect(api.skillSettingsImport).toHaveBeenCalledTimes(2));
  });

  it("UninstallDialog confirms once and locks against a second submit under StrictMode", async () => {
    let finish!: () => void;
    const api: PluginCatalogApi = {
      pluginCatalogSnapshot: vi.fn(async (): Promise<PluginSettingsSnapshot> => ({ markets: [], installed: [installed], inventory: [{ id: installed.id, title: installed.title, core: false, client: false, toggleable: true, state: "active", via: "default" }] })),
      pluginMarketAdd: vi.fn(async () => undefined), pluginMarketRefresh: vi.fn(async () => undefined), pluginMarketRemove: vi.fn(async () => undefined),
      pluginPreview: vi.fn(), pluginInstall: vi.fn(async () => undefined), pluginDiscard: vi.fn(async () => undefined),
      pluginUninstall: vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })), pluginSetEnabled: vi.fn(async () => undefined),
    };
    render(<StrictMode><PluginsPanel api={api} t={t} /></StrictMode>);
    fireEvent.click((await screen.findAllByRole("button", { name: "Plugin details Helper" }))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Uninstall" }));
    const dialog = await screen.findByRole("dialog", { name: "Uninstall Helper?" });
    expect(dialog.textContent).toContain("/review");
    expect(dialog.textContent).toContain("Sources, manual installs and user data are preserved.");
    const confirm = screen.getByRole("button", { name: "Confirm uninstall" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(api.pluginUninstall).toHaveBeenCalledTimes(1);
    expect(api.pluginUninstall).toHaveBeenCalledWith("installed-test");
    await waitFor(() => expect(screen.getByRole("button", { name: "Uninstalling…" })).toBeDisabled());
    await act(async () => { finish(); });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("SkillValidationDialog renders facts and closes on Escape under StrictMode", async () => {
    const row: SkillValidationRow = { id: "project:review/SKILL.md", managedId: "review", name: "review", description: "Review changes", source: "project", file: "review/SKILL.md", enabled: true, loadable: true, state: "active", diagnostics: [] };
    const onClose = vi.fn();
    render(<StrictMode><SkillValidationDialog row={row} label={skillLabel} onClose={onClose} onViewActive={vi.fn()} /></StrictMode>);
    const dialog = screen.getByRole("dialog", { name: "Validation details" });
    expect(dialog.textContent).toContain("review");
    expect(dialog.textContent).not.toMatch(/settings\.skills\./);
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });
});
