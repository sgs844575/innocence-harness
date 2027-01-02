// @vitest-environment jsdom
// QA 独立验证（G-17 · 第二轮）：X-3 从仓库表单进入的替换预览必须找回被替换
// 副本的状态——停用副本显示 willStayOff 而非 applyNew、显示旧→新版本过渡、
// 同提交显示 up-to-date 且禁用提交；全新安装不受影响。经真实 PluginsPanel
// 的「从 Git 安装」表单入口走查（dialog.installedId 未设，target 端口查找）。
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import type { InstalledPlugin, InstallPreview, PluginCatalogApi, PluginSettingsSnapshot } from "../../../../../shared/pluginCatalogIpc";
import { PluginsPanel } from "./PluginsPanel";
import { createT } from "../../../lib/i18n";

afterEach(cleanup);
const t = createT("en-US");

const installedCopy = (overrides: Partial<InstalledPlugin> = {}): InstalledPlugin => ({
  id: "installed-helper", name: "helper", title: "Helper", description: "Review changes", version: "1.3.0", format: "bundle",
  components: ["skills"], unsupported: [], installable: true, source: { url: "https://git.example.org/team/plugins.git", path: "." },
  commit: "b".repeat(40), installedAt: "2027-01-01", manifest: { chosen: "plugin.json", candidates: ["plugin.json"], ignored: [] },
  loadable: [{ kind: "skill", file: "skills/review/SKILL.md", invocation: "/review" }], skipped: [], ...overrides,
});
const previewOf = (overrides: Partial<InstallPreview> = {}): InstallPreview => ({
  token: "preview", id: "installed-helper", name: "helper", title: "Helper", description: "Review changes", version: "1.4.0", format: "bundle",
  components: ["skills"], unsupported: [], installable: true, source: { url: "https://git.example.org/team/plugins.git", path: "." },
  commit: "a".repeat(40), replacing: true, manifest: { chosen: "plugin.json", candidates: ["plugin.json"], ignored: [] },
  loadable: [{ kind: "skill", file: "skills/review/SKILL.md", invocation: "/review" }], skipped: [], ...overrides,
});
function apiWith(installed: InstalledPlugin[], inventoryState: "active" | "disabled-by-config", preview: InstallPreview): PluginCatalogApi {
  const snapshot: PluginSettingsSnapshot = {
    markets: [], installed,
    inventory: installed.map((row) => ({ id: row.id, title: row.title, core: false, client: false, toggleable: true, state: inventoryState, via: "default" as const })),
  };
  return {
    pluginCatalogSnapshot: vi.fn(async () => snapshot),
    pluginMarketAdd: vi.fn(async () => undefined), pluginMarketRefresh: vi.fn(async () => undefined), pluginMarketRemove: vi.fn(async () => undefined),
    pluginPreview: vi.fn(async () => preview), pluginInstall: vi.fn(async () => undefined), pluginDiscard: vi.fn(async () => undefined),
    pluginUninstall: vi.fn(async () => undefined), pluginSetEnabled: vi.fn(async () => undefined),
  };
}
// 经「从仓库安装」表单入口打开预览（dialog.installedId 未设）。
async function openViaForm(api: PluginCatalogApi) {
  render(<StrictMode><PluginsPanel api={api} t={t} /></StrictMode>);
  fireEvent.click(await screen.findByRole("button", { name: "Install from repository" }));
  const dialog = await screen.findByTestId("plugin-install-dialog");
  fireEvent.change(screen.getByRole("textbox", { name: "Git repository URL" }), { target: { value: "https://git.example.org/team/plugins.git" } });
  fireEvent.submit(dialog.querySelector("form")!);
  return screen.findByTestId("plugin-preview-summary");
}

describe("QA X-3 form-entered replacement preview recovers the replaced copy", () => {
  it("shows willStayOff, the old→new transition and no applyNew for a disabled replaced copy", async () => {
    const api = apiWith([installedCopy()], "disabled-by-config", previewOf());
    const summary = await openViaForm(api);
    expect(summary.textContent).toContain("It will remain disabled after the update.");
    expect(summary.textContent).not.toContain("Enabled components load in new chats.");
    expect(summary.textContent).toContain("1.3.0");
    expect(summary.textContent).toContain("1.4.0");
    expect(summary.textContent).toMatch(/1\.3\.0.*1\.4\.0/);
  });

  it("shows the up-to-date notice and disables submit for a same-commit form preview", async () => {
    const api = apiWith([installedCopy()], "active", previewOf({ commit: "b".repeat(40) }));
    const summary = await openViaForm(api);
    expect(summary.textContent).toContain("This revision is already installed.");
    const submit = screen.getByRole("button", { name: "Confirm update" });
    await waitFor(() => expect(submit).toBeDisabled());
    // 禁用按钮不触发提交（点击而非绕过禁用的 form.submit）。
    fireEvent.click(submit);
    expect(api.pluginInstall).not.toHaveBeenCalled();
  });

  it("keeps a fresh install unchanged: no stay-off line and no version transition", async () => {
    const api = apiWith([], "active", previewOf({ replacing: false, id: "installed-new" }));
    const summary = await openViaForm(api);
    expect(summary.textContent).not.toContain("It will remain disabled after the update.");
    // 全新安装显示安装范围（非更新范围），无旧→新过渡。
    expect(summary.textContent).toContain("Install scope");
    expect(summary.textContent).not.toContain("Update scope");
    expect(summary.textContent).not.toMatch(/1\.3\.0/);
    expect(summary.textContent).toContain("1.4.0");
    expect(screen.getByRole("button", { name: "Install plugin" })).not.toBeDisabled();
  });
});
