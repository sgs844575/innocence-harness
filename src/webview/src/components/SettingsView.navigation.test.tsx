// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { SkillValidationRow } from "../../../shared/skillSettingsIpc";
import type { InstalledPlugin, PluginCatalogApi } from "../../../shared/pluginCatalogIpc";
import { createT } from "../lib/i18n";
import { SettingsView } from "./SettingsView";

afterEach(cleanup);
const skill: SkillValidationRow = { id: "plugin:docs:doc-check", name: "doc-check", description: "Check documentation", source: "plugin", pluginId: "docs", file: "skills/doc-check/SKILL.md", enabled: true, loadable: true, diagnostics: [], state: "active" };
const plugin: InstalledPlugin = { id: "docs", name: "docs", title: "Documentation Tools", description: "Check documentation", version: "1.0.0", format: "bundle", components: ["skills"], unsupported: [], installable: true, source: { url: "https://git.example.org/docs.git" }, commit: "a".repeat(40), installedAt: "2026-12-31" };
const skillsApi = () => ({
  subagentWorkspaces: vi.fn(async () => []), skillSettingsValidate: vi.fn(async () => ({ rows: [skill] })),
  skillSettingsList: vi.fn(async () => []), skillSettingsEnable: vi.fn(async () => {}), skillSettingsRemove: vi.fn(async () => {}),
  skillSettingsDiscover: vi.fn(async () => []), skillSettingsImport: vi.fn(async () => {}),
  skillSettingsPlugins: vi.fn(async () => [{ id: "docs", title: "Documentation Tools", skills: [{ name: "doc-check", description: "Check documentation" }] }]),
});
const catalogApi = (): PluginCatalogApi => ({
  pluginCatalogSnapshot: vi.fn(async () => ({ markets: [], installed: [plugin], inventory: [{ id: "docs", title: "Documentation Tools", core: false, client: false, toggleable: true, state: "active" as const, via: "default" as const }] })),
  pluginMarketAdd: vi.fn(async () => {}), pluginMarketRefresh: vi.fn(async () => {}), pluginMarketRemove: vi.fn(async () => {}),
  pluginPreview: vi.fn(async () => ({ ...plugin, token: "preview", replacing: false })), pluginInstall: vi.fn(async () => {}),
  pluginDiscard: vi.fn(async () => {}), pluginUninstall: vi.fn(async () => {}), pluginSetEnabled: vi.fn(async () => {}),
});
const baseProps = { t: createT("en-US"), settings: null, appInfo: null, onPatchSettings: () => {}, onSetTheme: () => {} };

it("opens the independent shortcut settings section without waiting for provider settings", () => {
  render(<SettingsView {...baseProps} section="shortcuts" />);
  expect(screen.getByRole("heading", { name: "Keyboard shortcuts" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Change shortcut for Search chats" })).toBeEnabled();
});

it("forwards section navigation from the plugin contribution group through SettingsView", async () => {
  const navigate = vi.fn();
  render(<SettingsView {...baseProps} section="skills" skillsApi={skillsApi()} onNavigateSection={navigate} />);
  fireEvent.click(await screen.findByRole("button", { name: "View plugin · Documentation Tools" }));
  expect(navigate).toHaveBeenCalledWith("plugins");
});

it("forwards section navigation from the plugin row through SettingsView", async () => {
  const navigate = vi.fn();
  render(<SettingsView {...baseProps} section="plugins" pluginCatalogApi={catalogApi()} onNavigateSection={navigate} />);
  fireEvent.click((await screen.findAllByRole("button", { name: "Plugin details Documentation Tools" }))[0]);
  fireEvent.click(screen.getByRole("button", { name: "View contributed skills" }));
  expect(navigate).toHaveBeenCalledWith("skills");
});

it("renders both panels without navigation controls when the callback is absent", async () => {
  const { unmount } = render(<SettingsView {...baseProps} section="skills" skillsApi={skillsApi()} />);
  await screen.findByText("doc-check");
  expect(screen.queryByRole("button", { name: /View plugin/ })).toBeNull();
  unmount(); cleanup();
  render(<SettingsView {...baseProps} section="plugins" pluginCatalogApi={catalogApi()} />);
  fireEvent.click((await screen.findAllByRole("button", { name: "Plugin details Documentation Tools" }))[0]);
  expect(screen.queryByRole("button", { name: "View contributed skills" })).toBeNull();
});
