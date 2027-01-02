// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import type { InstalledPlugin, InstallPreview, PluginCatalogApi, PluginSettingsSnapshot } from "../../../../../shared/pluginCatalogIpc";
import { PluginCatalogErrorReasons } from "../../../../../shared/pluginCatalogIpc";
import { PluginsPanel } from "./PluginsPanel";
import { InstallDialog } from "./InstallDialog";
import { PluginPreviewSummary } from "./PluginPreviewSummary";
import { UninstallDialog } from "./UninstallDialog";
import { createT } from "../../../lib/i18n";
import { pluginComponentLabel } from "./pluginPresentation";

afterEach(() => { cleanup(); vi.useRealTimers(); });
const t = (key: string) => createT("en-US")(key);
const preview: InstallPreview = { token: "preview", id: "installed-test", name: "helper", title: "Helper", description: "Review changes", version: "1.0", format: "bundle", components: ["skills"], unsupported: ["hooks"], installable: true, source: { url: "https://git.example.org/team/plugins.git", path: "." }, commit: "a".repeat(40), replacing: false, manifest: { chosen: ".codex-plugin/plugin.json", candidates: [".codex-plugin/plugin.json", "plugin.json"], ignored: ["plugin.json"] }, loadable: [{ kind: "skill", file: "skills/review/SKILL.md", invocation: "/review" }], skipped: [{ kind: "skill", file: "skills/links/SKILL.md", reason: "required-empty" }] };
const installed = (overrides: Partial<InstalledPlugin> = {}): InstalledPlugin => {
  const { token: _token, replacing: _replacing, ...rest } = preview;
  return { ...rest, installedAt: "2026-12-30", ...overrides };
};
function fakeApi(snapshot?: Partial<PluginSettingsSnapshot>): PluginCatalogApi {
  return {
    pluginCatalogSnapshot: vi.fn(async () => ({ markets: [], installed: [], inventory: [
      { id: "core", title: "Core", core: true, client: false, toggleable: false, state: "active" as const, via: "default" as const },
      { id: "helper", title: "Helper", core: false, client: false, toggleable: true, state: "active" as const, via: "default" as const },
    ], ...snapshot })),
    pluginMarketAdd: vi.fn(async () => undefined), pluginMarketRefresh: vi.fn(async () => undefined), pluginMarketRemove: vi.fn(async () => undefined),
    pluginPreview: vi.fn(async () => preview), pluginInstall: vi.fn(async () => undefined), pluginDiscard: vi.fn(async () => undefined),
    pluginUninstall: vi.fn(async () => undefined), pluginSetEnabled: vi.fn(async () => undefined),
  };
}
describe("plugin settings", () => {
  it("shows a preview under StrictMode after effect replay", async () => {
    const api = fakeApi();
    render(<StrictMode><InstallDialog api={api} t={t} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} /></StrictMode>);
    fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
    expect(await screen.findByTestId("plugin-preview-summary")).toHaveTextContent("Helper");
    expect(api.pluginPreview).toHaveBeenCalledTimes(1);
  });
  it("unlocks the dialog after a StrictMode read failure and allows another submit", async () => {
    const api = fakeApi();
    vi.mocked(api.pluginPreview).mockRejectedValueOnce(new Error("Repository unavailable"));
    render(<StrictMode><InstallDialog api={api} t={t} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} /></StrictMode>);
    const read = screen.getByRole("button", { name: "Read plugin details" });
    fireEvent.click(read);
    expect(await screen.findByRole("alert")).toHaveTextContent("Can’t read the source");
    await waitFor(() => expect(screen.getByTestId("plugin-install-dialog")).toHaveAttribute("aria-busy", "false"));
    expect(screen.getByRole("button", { name: "Reload preview" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Reload preview" }));
    expect(await screen.findByTestId("plugin-preview-summary")).toHaveTextContent("Helper");
    expect(api.pluginPreview).toHaveBeenCalledTimes(2);
  });
  it("unlocks the dialog after a StrictMode install failure and permits a second install", async () => {
    const api = fakeApi();
    vi.mocked(api.pluginInstall).mockRejectedValueOnce(new Error("Connection interrupted"));
    render(<StrictMode><InstallDialog api={api} t={t} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} /></StrictMode>);
    fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
    await screen.findByTestId("plugin-preview-summary");
    const install = screen.getByRole("button", { name: "Install plugin" });
    const form = install.closest("form")!;
    fireEvent.submit(form);
    expect(await screen.findByRole("alert")).toHaveTextContent("Can’t read the source");
    await waitFor(() => expect(screen.getByTestId("plugin-install-dialog")).toHaveAttribute("aria-busy", "false"));
    expect(screen.getByRole("button", { name: "Cancel" })).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "Back" })).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Reload preview" }));
    await waitFor(() => expect(screen.getByTestId("plugin-install-dialog")).toHaveAttribute("aria-busy", "false"));
    fireEvent.submit(form);
    await waitFor(() => expect(api.pluginInstall).toHaveBeenCalledTimes(2));
    expect(api.pluginInstall).toHaveBeenLastCalledWith("preview");
  });
  it("hides raw marketplace service errors and retries a failed sync", async () => {
    const api = fakeApi({ markets: [
      { id: "one", title: "Default one", source: { url: "https://git.example.org/one.git" }, updatedAt: "", entries: [], syncError: "Connection unavailable" },
      { id: "two", title: "Default two", source: { url: "https://git.example.org/two.git" }, updatedAt: "2026-01-01", entries: [{ name: "Available helper", description: "Review files", source: preview.source }] },
    ] });
    render(<PluginsPanel api={api} t={t} />);
    await screen.findByText("Core");
    fireEvent.click(screen.getByRole("button", { name: "Discover" }));
    expect(screen.getByText("Available helper")).toBeTruthy();
    expect(screen.queryByText(/Connection unavailable/)).toBeNull();
    expect(screen.getByText(/Default one · Sync failed/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sync" }));
    await waitFor(() => expect(api.pluginMarketRefresh).toHaveBeenCalledWith("one"));
    await waitFor(() => expect(api.pluginMarketRefresh).toHaveBeenCalledWith("one"));
    fireEvent.click(screen.getByRole("button", { name: /Marketplaces/ }));
    expect(screen.queryByText(/Invalid Date/)).toBeNull();
    expect(screen.getByText(/Not synced yet/)).toBeTruthy();
  });
  it("shows a safe read failure and retries the plugin snapshot", async () => {
  const api = fakeApi();
  vi.mocked(api.pluginCatalogSnapshot).mockRejectedValueOnce(new Error("raw socket failure with secret"));
  render(<PluginsPanel api={api} t={t} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t read the list. Try again.");
  expect(screen.queryByText(/raw socket/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Refresh list" }));
  expect(await screen.findByText("Core")).toBeTruthy();
});
it("renders inventory, protects required plugins, filters and toggles an editable plugin", async () => {
    const api = fakeApi(); render(<PluginsPanel api={api} t={t} />);
    expect(await screen.findByRole("switch", { name: "Enable Core" })).toBeDisabled();
    fireEvent.click(screen.getByRole("switch", { name: "Enable Helper" }));
    await waitFor(() => expect(api.pluginSetEnabled).toHaveBeenCalledWith("helper", false));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "absent" } });
    expect(await screen.findByText("No matches")).toBeTruthy();
    const clear = screen.getByRole("button", { name: "Clear search" });
    fireEvent.click(clear);
    expect(await screen.findByText("Core")).toBeTruthy();
  });
  it("offers a clear-search action in each empty plugin tab for both locales", async () => {
    const { unmount } = render(<PluginsPanel api={fakeApi()} t={t} />);
    await screen.findByText("Core");
    for (const tab of ["Installed", "Discover", "Marketplaces"]) {
      fireEvent.click(screen.getByRole("button", { name: new RegExp(tab) }));
      fireEvent.change(screen.getByRole("searchbox"), { target: { value: "absent" } });
      const status = await screen.findByRole("status");
      expect(status.classList.contains("min-h-[180px]")).toBe(true);
      expect(status.classList.contains("border")).toBe(true);
      expect(status.querySelector("strong")).toHaveTextContent("No matches");
      expect(status.querySelector("svg")?.classList.contains("lucide-search")).toBe(true);
      expect(status.textContent).toContain("Try another name or clear the search.");
      fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
      expect(screen.getByRole("searchbox")).toHaveValue("");
    }
    unmount(); cleanup();
    render(<PluginsPanel api={fakeApi()} t={createT("zh-CN")} />);
    await screen.findByText("Core");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "absent" } });
    const status = await screen.findByRole("status");
    expect(status.querySelector("strong")).toHaveTextContent("没有匹配项");
    expect(status.querySelector("svg")?.classList.contains("lucide-search")).toBe(true);
    expect(status.textContent).toContain("尝试其他名称或清空搜索。");
    expect(screen.getByRole("button", { name: "清空搜索" })).toBeTruthy();
  });
  it("shows a useful empty marketplace view and opens the add-source dialog", async () => {
    render(<PluginsPanel api={fakeApi()} t={t} />);
    await screen.findByText("Core");
    fireEvent.click(screen.getByRole("button", { name: "Discover" }));
    fireEvent.click(screen.getByRole("button", { name: "Add marketplace" }));
    expect(screen.getByRole("dialog", { name: "Add marketplace" })).toBeTruthy();
  });
  it.each([
    ["zh-CN", "技能", "命令"],
    ["en-US", "Skill", "Command"],
  ] as const)("renders canonical singular component kinds as %s copy", async (lang, skill, command) => {
    const api = fakeApi();
    vi.mocked(api.pluginPreview).mockResolvedValue({ ...preview, loadable: [{ kind: "skill", file: "skills/review/SKILL.md" }, { kind: "command", file: "commands/release.md" }] });
    render(<InstallDialog api={api} t={createT(lang)} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: createT(lang)("settings.plugins.preview") }));
    const summary = await screen.findByTestId("plugin-preview-summary");
    expect(summary.textContent).toContain(skill);
    expect(summary.textContent).toContain(command);
    for (const item of summary.querySelectorAll("li")) {
      expect(item.querySelector("code")?.parentElement?.classList.contains("justify-between")).toBe(true);
    }
    expect([...summary.querySelectorAll("li span")].map((node) => node.textContent)).not.toContain("skill");
    expect([...summary.querySelectorAll("li span")].map((node) => node.textContent)).not.toContain("command");
  });
  it.each([
    ["zh-CN", "技能", "命令", "原生运行时"],
    ["en-US", "Skill", "Command", "Native runtime"],
  ] as const)("uses dedicated ready-kind labels without exposing orphaned shared component keys in %s", (lang, skill, command, runtime) => {
    const translate = createT(lang);
    expect(pluginComponentLabel("skill", translate)).toBe(skill);
    expect(pluginComponentLabel("command", translate)).toBe(command);
    expect(pluginComponentLabel("runtime", translate)).toBe(runtime);
    expect(translate("settings.plugins.component.skills")).toBe("settings.plugins.component.skills");
    expect(translate("settings.plugins.component.commands")).toBe("settings.plugins.component.commands");
  });
  it.each([
    ["skill", "技能", "Skill"], ["skills", "技能", "Skill"],
    ["command", "命令", "Command"], ["commands", "命令", "Command"],
    ["runtime", "原生运行时", "Native runtime"],
    ["agents", "子代理", "Subagents"], ["mcpServers", "工具服务器", "Tool servers"],
    ["hooks", "生命周期钩子", "Lifecycle hooks"], ["lspServers", "语言服务器", "Language servers"],
    ["apps", "平台账号连接器", "Host account connectors"], ["outputStyles", "输出样式", "Output styles"],
    ["dependencies", "插件依赖", "Plugin dependencies"], ["buildRequired", "需要先构建运行文件", "Runtime build required"],
    ["mcpServer", "工具服务器", "Tool servers"], ["lspServer", "语言服务器", "Language servers"],
    ["agent", "子代理", "Subagents"], ["hook", "生命周期钩子", "Lifecycle hooks"],
    ["mcpServers: invalid configuration", "工具服务器", "Tool servers"],
  ] as const)("localizes file-less preview and uninstall component kind %s in both locales", (kind, zh, en) => {
    for (const [lang, expected] of [["zh-CN", zh], ["en-US", en]] as const) {
      const translate = createT(lang);
      const loadable = { kind: kind.split(":")[0], file: "" } as NonNullable<InstallPreview["loadable"]>[number];
      const { unmount } = render(<PluginPreviewSummary preview={{ ...preview, unsupported: [], loadable: [loadable], skipped: [{ kind, file: undefined, reason: "invalid-config" }] }} t={translate} />);
      const skippedRow = screen.getByRole("list", { name: translate("settings.plugins.preview.skipped") }).querySelector("li")!;
      expect(skippedRow.querySelector("code")).toBeNull();
      expect(skippedRow.querySelector("span")?.textContent).toBe(expected);
      const loadableRow = screen.getByRole("list", { name: translate("settings.plugins.preview.loadable") }).querySelector("li")!;
      expect(loadableRow.querySelector("code")).toBeNull();
      expect(loadableRow.querySelector("span")?.textContent).toBe(expected);
      expect(loadableRow.querySelector("span")?.parentElement?.classList.contains("justify-between")).toBe(true);
      expect(loadableRow.textContent).toBe(expected);
      unmount();
      const { unmount: unmountUninstall } = render(<UninstallDialog plugin={installed({ loadable: [loadable] })} t={translate} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />);
      const leavingRow = screen.getByTestId("plugin-uninstall-dialog").querySelector("li")!;
      expect(leavingRow.querySelector("code")).toBeNull();
      expect(leavingRow.querySelector("span")?.textContent).toBe(expected);
      expect(leavingRow.querySelector("span")?.classList.contains("font-mono")).toBe(false);
      unmountUninstall();
    }
  });
  it("shows only old to new version text in an update preview", async () => {
    const api = fakeApi();
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} installed={installed({ version: "0.9.0" })} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
    const summary = await screen.findByTestId("plugin-preview-summary");
    expect(summary.textContent).toContain("0.9.0");
    expect(summary.textContent).toContain("1.0");
    expect(summary.textContent).not.toMatch(/0\.9\.0.*1\.0.*1\.0/);
  });
  it("downloads a preview before install, exposes unsupported components and submits its token", async () => {
    const api = fakeApi(); const onClose = vi.fn();
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} onClose={onClose} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
    await screen.findByText("Helper");
    expect(screen.getByText(/Not supported here.*Lifecycle hooks/)).toBeTruthy();
    expect(screen.getByText(".codex-plugin/plugin.json")).toBeTruthy();
    expect(screen.getByText("plugin.json")).toBeTruthy();
    expect(screen.getByText(/No manifests are merged/)).toBeTruthy();
    expect(screen.getByText(/skills\/review\/SKILL.md/)).toBeTruthy();
    expect(screen.getByText(/A required field is empty/)).toBeTruthy();
    expect(screen.getByText(/Only files and declarations were checked/)).toBeTruthy();
    expect(api.pluginInstall).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Install plugin" }));
    await waitFor(() => expect(api.pluginInstall).toHaveBeenCalledWith("preview"));
    expect(onClose).toHaveBeenCalled();
  });
  it("keeps the action row outside the scrolling body when a preview is shown", async () => {
    const api = fakeApi();
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
    await screen.findByTestId("plugin-preview-summary");
    const dialog = screen.getByTestId("plugin-install-dialog");
    const scroller = dialog.querySelector(".overflow-y-auto")!;
    const install = screen.getByRole("button", { name: "Install plugin" });
    expect(scroller.contains(install)).toBe(false);
    expect(dialog.contains(install)).toBe(true);
    expect(dialog.querySelector("[aria-label='Close']")?.classList.contains("size-8")).toBe(true);
  });
  it("distinguishes pending recovery from a successful rollback and lets the user recheck", async () => {
    const api = fakeApi();
    vi.mocked(api.pluginInstall).mockRejectedValueOnce(new Error(PluginCatalogErrorReasons.updateNeedsRecovery));
    vi.mocked(api.pluginPreview).mockResolvedValue({ ...preview, replacing: true });
    const translate = createT("zh-CN");
    render(<InstallDialog api={api} t={translate} market={false} source={preview.source} installed={installed({ commit: "b".repeat(40) })} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: translate("settings.plugins.preview") }));
    fireEvent.click(await screen.findByRole("button", { name: translate("settings.plugins.update") }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("旧版尚未恢复");
    expect(alert).not.toHaveTextContent("已保留");
    fireEvent.click(screen.getByRole("button", { name: "重新核对" }));
    await waitFor(() => expect(api.pluginPreview).toHaveBeenCalledTimes(2));
    expect(api.pluginInstall).toHaveBeenCalledOnce();
  });
  it("retries adding a market and refreshes its list without invoking plugin preview", async () => {
    const api = fakeApi();
    const changed = vi.fn();
    vi.mocked(api.pluginMarketAdd).mockRejectedValueOnce(new Error("offline"));
    render(<InstallDialog api={api} t={t} market source={preview.source} onClose={vi.fn()} onChanged={changed} />);
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    await waitFor(() => expect(changed).toHaveBeenCalledWith({ kind: "market" }));
    expect(api.pluginMarketAdd).toHaveBeenCalledTimes(2);
    expect(api.pluginPreview).not.toHaveBeenCalled();
  });
  it.each([true, false])("guards the same revision only for the matching installation id (%s)", async (same) => {
    const api = fakeApi();
    vi.mocked(api.pluginPreview).mockResolvedValue({ ...preview, id: same ? preview.id : "other", replacing: same });
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} installed={installed()} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
    const button = await screen.findByRole("button", { name: same ? "Confirm update" : "Install plugin" });
    expect((button as HTMLButtonElement).disabled).toBe(same);
    fireEvent.submit(button.closest("form")!);
    expect(api.pluginInstall).toHaveBeenCalledTimes(same ? 0 : 1);
  });
  it("shows the approved Chinese update-failure and blocked labels", async () => {
    const translate = createT("zh-CN");
    const api = fakeApi();
    vi.mocked(api.pluginInstall).mockRejectedValueOnce(new Error(PluginCatalogErrorReasons.updatePreserved));
    render(<InstallDialog api={api} t={translate} market={false} source={preview.source} installed={installed({ version: "1.3.0", commit: "b".repeat(40) })} onClose={vi.fn()} onChanged={vi.fn()} />);
    vi.mocked(api.pluginPreview).mockResolvedValueOnce({ ...preview, replacing: true });
    fireEvent.click(screen.getByRole("button", { name: translate("settings.plugins.preview") }));
    await screen.findByTestId("plugin-preview-summary");
    fireEvent.submit(screen.getByRole("button", { name: translate("settings.plugins.update") }).closest("form")!);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("更新失败。旧版 1.3.0 和原启停状态已保留。");
    expect(alert.querySelector("svg")?.classList.contains("lucide-circle-alert")).toBe(true);
    expect(alert.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(alert.querySelector("svg")?.getAttribute("width")).toBe("16");
    expect(screen.getByRole("alert").textContent).not.toContain("重新读取");
    expect(screen.getByRole("button", { name: "重新核对" })).toBeTruthy();
  });
  it.each([
    ["stale preview", PluginCatalogErrorReasons.previewExpired, false],
    ["failed update", PluginCatalogErrorReasons.updatePreserved, true],
  ] as const)("keeps the %s error outside the scrolling body", async (_case, reason, replacing) => {
    const api = fakeApi();
    vi.mocked(api.pluginPreview).mockResolvedValue({ ...preview, replacing });
    vi.mocked(api.pluginInstall).mockRejectedValueOnce(new Error(`${reason} Review the source.`));
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} installed={replacing ? installed({ commit: "b".repeat(40) }) : undefined} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
    await screen.findByTestId("plugin-preview-summary");
    const submit = screen.getByRole("button", { name: replacing ? "Confirm update" : "Install plugin" });
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.submit(submit.closest("form")!);
    const alert = await screen.findByRole("alert");
    const dialog = screen.getByTestId("plugin-install-dialog");
    const scroller = dialog.querySelector(".overflow-y-auto")!;
    expect(scroller.contains(alert)).toBe(false);
    expect(alert.parentElement).toBe(scroller.parentElement);
    expect(alert.classList.contains("shrink-0")).toBe(true);
    expect(alert.querySelector("svg")?.classList.contains("lucide-circle-alert")).toBe(true);
    expect(alert.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(alert.querySelector("svg")?.getAttribute("width")).toBe("16");
    expect(dialog.contains(alert)).toBe(true);
  });
  it("keeps the busy status outside the scrolling body between the error and footer", async () => {
    const api = fakeApi(); let finish!: () => void;
    vi.mocked(api.pluginInstall).mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
    await screen.findByTestId("plugin-preview-summary");
    const form = screen.getByTestId("plugin-install-dialog").querySelector("form")!;
    const scroller = form.querySelector(".overflow-y-auto")!;
    fireEvent.submit(form);
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("Installing…");
    expect(status.classList.contains("shrink-0")).toBe(true);
    expect(scroller.contains(status)).toBe(false);
    expect(status.parentElement).toBe(scroller.parentElement);
    expect(status.nextElementSibling?.classList.contains("border-t")).toBe(true);
    finish(); await Promise.resolve();
  });
  it("keeps long repository, revision and path inputs ellipsized instead of overflowing", async () => {
    const api = fakeApi();
    render(<InstallDialog api={api} t={t} market={false} source={{ url: `https://git.example.org/${"segment/".repeat(40)}`, ref: "branch-".repeat(50), path: "nested/".repeat(60) }} onClose={vi.fn()} onChanged={vi.fn()} />);
    const fields = [
      screen.getByRole("textbox", { name: "Git repository URL" }),
      screen.getByRole("textbox", { name: "Branch or tag" }),
      screen.getByRole("textbox", { name: "Repository subdirectory (optional)" }),
    ];
    expect(fields).toHaveLength(3);
    for (const field of fields) {
      expect(field.classList.contains("truncate")).toBe(true);
      expect(field.classList.contains("font-mono")).toBe(true);
      expect((field as HTMLInputElement).value.length).toBeGreaterThan(100);
    }
    expect(fields[0].classList.contains("text-ellipsis")).toBe(true);
    expect(fields[0].classList.contains("overflow-hidden")).toBe(true);
  });
  it("discards a preview on cancellation and keeps an error visible for retry", async () => {
    const api = fakeApi(); const onClose = vi.fn();
    vi.mocked(api.pluginPreview).mockRejectedValueOnce(new Error("Repository unavailable"));
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} onClose={onClose} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Can’t read the source. Check the address or try again later.");
    fireEvent.click(await screen.findByRole("button", { name: "Reload preview" }));
    await screen.findByText("Helper");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(api.pluginDiscard).toHaveBeenCalledWith("preview"));
    expect(onClose).toHaveBeenCalled();
  });
  it.each([
    ["no-components", "No loadable components", "Installation blocked"],
    ["required-dependency", "A required dependency isn’t supported", "Installation blocked"],
    ["unsafe-path", "A skill path leaves the package folder", "Installation blocked"],
  ] as const)("disables installation with the specific %s reason", async (blocked, copy, action) => {
    const api = fakeApi(); vi.mocked(api.pluginPreview).mockResolvedValue({ ...preview, installable: false, blocked });
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
    expect(await screen.findByText(copy, { exact: false })).toBeTruthy();
    expect(screen.getByRole("button", { name: action })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Install plugin" })).toBeNull();
    expect(api.pluginInstall).not.toHaveBeenCalled();
  });
  it("disables an already installed revision without submitting", async () => {
    const api = fakeApi();
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} installed={installed()} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
    expect(await screen.findByText("This revision is already installed.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Install plugin" })).toBeDisabled();
    expect(api.pluginInstall).not.toHaveBeenCalled();
  });
  it("locks a pending install against a second submit from the old receipt", async () => {
    const api = fakeApi(); let finish!: () => void;
    vi.mocked(api.pluginInstall).mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
    await screen.findByText("Helper");
    const install = screen.getByRole("button", { name: "Install plugin" });
    fireEvent.click(install); fireEvent.click(install); fireEvent.submit(install.closest("form")!);
    expect(api.pluginInstall).toHaveBeenCalledTimes(1);
    expect(install).toBeDisabled();
    finish(); await Promise.resolve();
  });
  it("maps source failures to safe copy and re-reads a stale preview", async () => {
    const api = fakeApi();
    vi.mocked(api.pluginInstall).mockRejectedValueOnce(new Error(`${PluginCatalogErrorReasons.previewExpired} Preview the repository again.`));
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
    await screen.findByText("Helper");
    const submit = screen.getByRole("button", { name: "Install plugin" });
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.submit(submit.closest("form")!);
    await waitFor(() => expect(api.pluginInstall).toHaveBeenCalledWith("preview"));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Preview expired"));
    expect(api.pluginInstall).toHaveBeenCalledWith("preview");
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Reload preview" }));
    await screen.findByText("Helper");
    expect(api.pluginPreview).toHaveBeenCalledTimes(2);
  });
  it.each([
    ["zh-CN", "暂不能安装"],
    ["en-US", "Installation blocked"],
  ] as const)("uses the short blocked submit label in %s", async (lang, blockedLabel) => {
    const translate = createT(lang);
    const api = fakeApi();
    vi.mocked(api.pluginPreview).mockResolvedValueOnce({ ...preview, installable: false, blocked: "no-components" });
    render(<InstallDialog api={api} t={translate} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: translate("settings.plugins.preview") }));
    expect(await screen.findByRole("button", { name: blockedLabel })).toBeDisabled();
    expect(screen.queryByRole("button", { name: translate("settings.plugins.install") })).toBeNull();
  });
  it("keeps the old version copy after update failure and only allows re-reading", async () => {
    const api = fakeApi(); vi.mocked(api.pluginInstall).mockRejectedValueOnce(new Error(PluginCatalogErrorReasons.updatePreserved));
    const old = installed({ version: "1.3.0", installable: false, commit: "b".repeat(40) });
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} installed={old} onClose={vi.fn()} onChanged={vi.fn()} />);
    vi.mocked(api.pluginPreview).mockResolvedValueOnce({ ...preview, replacing: true });
    fireEvent.click(await screen.findByRole("button", { name: "Read plugin details" }));
    await screen.findByText("Confirm update");
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm update" })).toBeEnabled());
    fireEvent.submit(screen.getByRole("button", { name: "Confirm update" }).closest("form")!);
    expect(await screen.findByRole("alert")).toHaveTextContent("Update failed. Version 1.3.0 and its on/off setting were preserved.");
    expect(screen.getByRole("alert").textContent).not.toContain("Reload preview");
    expect(screen.getByRole("button", { name: "Review again" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Review again" }));
    expect(await screen.findByText(/1\.3\.0/)).toBeTruthy();
  });
  it("confirms uninstall scope and lists leaving components without discarding user data", async () => {
    const api = fakeApi({ installed: [installed()] }); render(<PluginsPanel api={api} t={t} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Plugin details Helper" }))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Uninstall" }));
    const dialog = await screen.findByRole("dialog", { name: "Uninstall Helper?" });
    expect(dialog.textContent).toContain("its installation record and related temporary files");
    expect(dialog.textContent).toContain("/review");
    expect(dialog.textContent).toContain("Sources, manual installs and user data are preserved.");
    expect(api.pluginUninstall).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm uninstall" }));
    await waitFor(() => expect(api.pluginUninstall).toHaveBeenCalledWith("installed-test"));
  });
  it.each([
    ["zh-CN", "更新失败。旧版 1.3.0 和原启停状态已保留。", "重新核对", "暂不能安装", "更新后保持停用。"],
    ["en-US", "Update failed. Version 1.3.0 and its on/off setting were preserved.", "Review again", "Installation blocked", "It will remain disabled after the update."],
  ] as const)("uses the approved update-failure and disabled-copy states in %s", async (lang, failure, review, blockedLabel, stayOff) => {
    const translate = createT(lang);
    const api = fakeApi();
    vi.mocked(api.pluginInstall).mockRejectedValueOnce(new Error(PluginCatalogErrorReasons.updatePreserved));
    const { unmount } = render(<InstallDialog api={api} t={translate} market={false} source={preview.source} installed={installed({ version: "1.3.0", commit: "b".repeat(40) })} onClose={vi.fn()} onChanged={vi.fn()} />);
    vi.mocked(api.pluginPreview).mockResolvedValueOnce({ ...preview, replacing: true });
    fireEvent.click(screen.getByRole("button", { name: translate("settings.plugins.preview") }));
    await screen.findByTestId("plugin-preview-summary");
    fireEvent.submit(screen.getByRole("button", { name: translate("settings.plugins.update") }).closest("form")!);
    expect(await screen.findByRole("alert")).toHaveTextContent(failure);
    expect(screen.getByRole("alert").textContent).not.toContain(translate("settings.plugins.reFetch"));
    expect(screen.getByRole("button", { name: review })).toBeTruthy();
    unmount(); cleanup();
    const blockedApi = fakeApi();
    vi.mocked(blockedApi.pluginPreview).mockResolvedValueOnce({ ...preview, installable: false, blocked: "no-components" });
    const { unmount: unmountBlocked } = render(<InstallDialog api={blockedApi} t={translate} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: translate("settings.plugins.preview") }));
    expect(await screen.findByRole("button", { name: blockedLabel })).toBeDisabled();
    expect(screen.queryByRole("button", { name: translate("settings.plugins.install") })).toBeNull();
    unmountBlocked(); cleanup();
    const offApi = fakeApi();
    vi.mocked(offApi.pluginPreview).mockResolvedValueOnce({ ...preview, replacing: true });
    render(<InstallDialog api={offApi} t={translate} market={false} source={preview.source} installed={installed({ version: "1.3.0", commit: "b".repeat(40) })} installedEnabled={false} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: translate("settings.plugins.preview") }));
    expect(await screen.findByText(stayOff)).toBeTruthy();
  });
  it.each([
    ["zh-CN", "生效"],
    ["en-US", "Active"],
  ] as const)("uses one active-state label in the row and its expanded details in %s", async (lang, active) => {
    render(<PluginsPanel api={fakeApi({ installed: [installed()] })} t={createT(lang)} />);
    fireEvent.click((await screen.findAllByRole("button", { name: lang === "zh-CN" ? "插件详情 Helper" : "Plugin details Helper" }))[0]);
    const labels = screen.getAllByText(active, { exact: true });
    expect(labels).toHaveLength(2);
    expect(screen.queryByText(lang === "zh-CN" ? "已启用" : "Enabled", { exact: true })).toBeNull();
  });
  it.each([
    ["zh-CN", "启用 Core", "生效"],
    ["en-US", "Enable Core", "Active"],
  ] as const)("hides the collapsed state label through the list container below the approved width in %s", async (lang, switchName, active) => {
    render(<PluginsPanel api={fakeApi()} t={createT(lang)} />);
    await screen.findByText("Core");
    const list = screen.getByRole("switch", { name: switchName }).closest("ul")!;
    const state = [...list.querySelectorAll("li > div > span")].find((node) => node.textContent === active)!;
    expect(list.classList.contains("@container")).toBe(true);
    expect(state.classList.contains("@max-[530px]:hidden")).toBe(true);
    expect(state.classList.contains("inline")).toBe(true);
    expect(state.classList.contains("sm:inline")).toBe(false);
    expect(state.classList.contains("hidden")).toBe(false);
  });
  it("keeps the update-scope hint for an installed copy that is disabled", async () => {
    const item = installed({ id: preview.id, title: "Helper", commit: "b".repeat(40) });
    const api = fakeApi({ installed: [item], inventory: [{ id: item.id, title: item.title, core: false, client: false, toggleable: true, state: "disabled-by-config", via: "default" }] });
    vi.mocked(api.pluginPreview).mockResolvedValueOnce({ ...preview, replacing: true });
    render(<PluginsPanel api={api} t={t} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Plugin details Helper" }))[0]);
    fireEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
    expect(await screen.findByText("It will remain disabled after the update.")).toBeTruthy();
    expect(screen.getByText(/Replace only the managed copy from this source/)).toBeTruthy();
  });
  it.each([
    ["zh-CN", "仅替换同一来源的受管副本，保留原启停状态。", "启用后在新会话中加载。已有会话保留原状态。", "更新后保持停用。"],
    ["en-US", "Replace only the managed copy from this source. Keep its on/off setting.", "Enabled components load in new chats. Existing chats keep their state.", "It will remain disabled after the update."],
  ] as const)("adds the approved enabled-update scope sentence in %s", async (lang, replaceScope, applyNew, stayOff) => {
    const translate = createT(lang);
    const api = fakeApi();
    vi.mocked(api.pluginPreview).mockResolvedValueOnce({ ...preview, replacing: true });
    render(<InstallDialog api={api} t={translate} market={false} source={preview.source} installed={installed({ version: "1.3.0", commit: "b".repeat(40) })} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: translate("settings.plugins.preview") }));
    const summary = await screen.findByTestId("plugin-preview-summary");
    expect(summary.textContent).toContain(replaceScope);
    expect(summary.textContent).toContain(applyNew);
    expect(summary.textContent).not.toContain(stayOff);
  });
  it.each([
    ["zh-CN", "更新后保持停用。", "启用后在新会话中加载。已有会话保留原状态。"],
    ["en-US", "It will remain disabled after the update.", "Enabled components load in new chats. Existing chats keep their state."],
  ] as const)("restores the installed copy and version transition for a repository-form replacement in %s", async (lang, stayOff, applyNew) => {
    const translate = createT(lang);
    const item = installed({ version: "1.3.0", commit: "b".repeat(40) });
    const api = fakeApi({ installed: [item], inventory: [{ id: item.id, title: item.title, core: false, client: false, toggleable: true, state: "disabled-by-config", via: "default" }] });
    vi.mocked(api.pluginPreview).mockResolvedValueOnce({ ...preview, version: "1.4.0", replacing: true });
    render(<PluginsPanel api={api} t={translate} />);
    fireEvent.click(await screen.findByRole("button", { name: translate("settings.plugins.fromGit") }));
    fireEvent.change(screen.getByRole("textbox", { name: translate("settings.plugins.repository") }), { target: { value: preview.source.url } });
    fireEvent.click(screen.getByRole("button", { name: translate("settings.plugins.preview") }));
    const summary = await screen.findByTestId("plugin-preview-summary");
    expect(summary.textContent).toContain(stayOff);
    expect(summary.textContent).not.toContain(applyNew);
    const header = summary.querySelector("h2")!.parentElement!;
    expect(header.textContent).toContain("1.3.0");
    expect(header.textContent).toContain("1.4.0");
    expect(header.textContent).toContain("→");
    expect(screen.getByRole("button", { name: translate("settings.plugins.update") })).not.toBeDisabled();
  });
  it.each([
    ["zh-CN", "当前已是此提交，无需更新。", "确认更新"],
    ["en-US", "This revision is already installed.", "Confirm update"],
  ] as const)("suppresses the repository-form action for an already installed commit in %s", async (lang, upToDate, update) => {
    const translate = createT(lang);
    const api = fakeApi({ installed: [installed()] });
    vi.mocked(api.pluginPreview).mockResolvedValueOnce({ ...preview, replacing: true });
    render(<PluginsPanel api={api} t={translate} />);
    fireEvent.click(await screen.findByRole("button", { name: translate("settings.plugins.fromGit") }));
    fireEvent.change(screen.getByRole("textbox", { name: translate("settings.plugins.repository") }), { target: { value: preview.source.url } });
    fireEvent.click(screen.getByRole("button", { name: translate("settings.plugins.preview") }));
    const summary = await screen.findByTestId("plugin-preview-summary");
    expect(summary.textContent).toContain(upToDate);
    expect(screen.getByRole("status")).toHaveTextContent(upToDate);
    const submit = screen.getByRole("button", { name: update });
    expect(submit).toBeDisabled();
    expect(api.pluginInstall).not.toHaveBeenCalled();
  });
  it.each([
    ["zh-CN", "为当前用户安装一个受管副本。启用后在新会话中加载。已有会话保留原状态。"],
    ["en-US", "Install a managed copy for this user. Enabled components load in new chats. Existing chats keep their state."],
  ] as const)("keeps a genuine fresh repository-form install unchanged in %s", async (lang, installScope) => {
    const translate = createT(lang);
    const api = fakeApi({ installed: [installed({ id: "another-plugin", title: "Another" })] });
    render(<PluginsPanel api={api} t={translate} />);
    fireEvent.click(await screen.findByRole("button", { name: translate("settings.plugins.fromGit") }));
    fireEvent.change(screen.getByRole("textbox", { name: translate("settings.plugins.repository") }), { target: { value: preview.source.url } });
    fireEvent.click(screen.getByRole("button", { name: translate("settings.plugins.preview") }));
    const summary = await screen.findByTestId("plugin-preview-summary");
    expect(summary.textContent).toContain(installScope);
    expect(summary.textContent).not.toContain(translate("settings.plugins.replaceScope"));
    expect(summary.textContent).not.toContain(translate("settings.plugins.willStayOff"));
    expect(summary.textContent).not.toContain(translate("settings.plugins.upToDate"));
    expect(summary.querySelector("h2")!.parentElement!.textContent).not.toContain("→");
    expect(screen.getByRole("button", { name: translate("settings.plugins.install") })).not.toBeDisabled();
  });
  it("keeps file-less aggregate rows to one right-aligned category label while file rows retain their wrapping path", () => {
    const longPath = `skills/${"cross-reference-checker-".repeat(6)}project/SKILL.md`;
    const loadable: NonNullable<InstallPreview["loadable"]> = [
      { kind: "skill", file: longPath },
      { kind: "mcpServers", file: "" },
    ];
    render(<PluginPreviewSummary preview={{ ...preview, unsupported: [], skipped: [], loadable }} t={t} />);
    const [fileRow, aggregate] = [...screen.getByRole("list", { name: "Loadable" }).querySelectorAll("li")];
    const path = fileRow.querySelector("code")!;
    const fileLabel = fileRow.querySelector("span")!;
    const aggregateLabel = aggregate.querySelector("span")!;
    expect(path.textContent).toBe(longPath);
    expect(path.classList.contains("min-w-0")).toBe(true);
    expect(path.classList.contains("wrap-anywhere")).toBe(true);
    expect(path.parentElement?.classList.contains("flex-wrap")).toBe(true);
    expect(path.parentElement?.classList.contains("justify-between")).toBe(true);
    expect(fileLabel.textContent).toBe("Skill");
    expect(aggregate.querySelector("code")).toBeNull();
    expect(aggregateLabel.textContent).toBe("Tool servers");
    expect(aggregate.textContent).toBe("Tool servers");
    expect(aggregateLabel.classList.contains("ml-auto")).toBe(true);
    expect(fileLabel.classList.contains("ml-auto")).toBe(true);
    expect(fileLabel.parentElement?.classList.contains("justify-between")).toBe(true);
    expect(aggregateLabel.parentElement?.classList.contains("justify-between")).toBe(true);
    expect(aggregateLabel.parentElement?.classList.contains("items-center")).toBe(true);
    expect(aggregateLabel.parentElement?.classList.contains("flex-wrap")).toBe(true);
  });
  it("renders uninstall invocations and paths in code and file-less categories in sans text", () => {
    const plugin = installed({ loadable: [
      { kind: "skill", file: "skills/review/SKILL.md", invocation: "/review" },
      { kind: "command", file: "commands/release.md" },
      { kind: "mcpServers", file: "" },
    ] });
    render(<UninstallDialog plugin={plugin} t={t} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    const [invocationRow, pathRow, aggregateRow] = [...screen.getByTestId("plugin-uninstall-dialog").querySelectorAll("li")];
    const invocation = invocationRow.querySelector("code")!;
    const path = pathRow.querySelector("code")!;
    expect(invocation.textContent).toBe("/review");
    expect(invocation.classList.contains("font-mono")).toBe(true);
    expect(path.textContent).toBe("commands/release.md");
    expect(path.classList.contains("font-mono")).toBe(true);
    expect(aggregateRow.querySelector("code")).toBeNull();
    expect(aggregateRow.querySelector("span")?.textContent).toBe("Tool servers");
    expect(aggregateRow.querySelector("span")?.classList.contains("font-mono")).toBe(false);
  });
  it("shows the same installed preview summary in a row expansion without repeating its title", async () => {
    const item = installed(); render(<PluginsPanel api={fakeApi({ installed: [item] })} t={t} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Plugin details Helper" }))[0]);
    const summary = screen.getByTestId("plugin-preview-summary");
    expect(summary.textContent).toContain(".codex-plugin/plugin.json");
    expect(summary.querySelector("h2")).toBeNull();
    expect(summary.textContent).not.toContain("Review changes");
    for (const item of summary.querySelectorAll("li")) {
      const kind = item.querySelector("span")!;
      expect(kind.parentElement?.classList.contains("justify-between")).toBe(true);
      expect(kind.textContent).toBe("Skill");
    }
  });
  it("discards a preview on back without installing and allows cancellation", async () => {
  const api = fakeApi(); const onClose = vi.fn();
  render(<InstallDialog api={api} t={t} market={false} source={preview.source} onClose={onClose} onChanged={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
  await screen.findByText("Helper");
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  await screen.findByRole("button", { name: "Read plugin details" });
  expect(api.pluginDiscard).toHaveBeenCalledWith("preview");
  expect(api.pluginInstall).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Read plugin details" }));
  await screen.findByText("Helper");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(api.pluginDiscard).toHaveBeenCalledTimes(2);
});
  it.each([
    ["zh-CN", "返回", "取消", "重新读取", "重新核对"],
    ["en-US", "Back", "Cancel", "Reload preview", "Review again"],
  ] as const)("offers Back only for form-origin previews and keeps the installed-row actions in %s", async (lang, back, cancel, reload, review) => {
    const translate = createT(lang);
    const installedPlugin = installed({ version: "1.3.0", commit: "b".repeat(40) });
    const openInstalledPreview = async (api: PluginCatalogApi) => {
      vi.mocked(api.pluginPreview).mockResolvedValueOnce({ ...preview, replacing: true });
      fireEvent.click((await screen.findAllByRole("button", { name: `${translate("settings.plugins.details")} Helper` }))[0]);
      fireEvent.click(screen.getByRole("button", { name: translate("settings.plugins.checkUpdate") }));
      fireEvent.click(screen.getByRole("button", { name: translate("settings.plugins.preview") }));
      await screen.findByTestId("plugin-preview-summary");
    };
    const staleApi = fakeApi({ installed: [installedPlugin] });
    vi.mocked(staleApi.pluginInstall).mockRejectedValueOnce(new Error(PluginCatalogErrorReasons.previewExpired));
    const { unmount } = render(<PluginsPanel api={staleApi} t={translate} />);
    await openInstalledPreview(staleApi);
    expect(screen.queryByRole("button", { name: back })).toBeNull();
    fireEvent.submit(screen.getByRole("button", { name: translate("settings.plugins.update") }).closest("form")!);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("button", { name: back })).toBeNull();
    expect(screen.getByRole("button", { name: reload })).toBeTruthy();
    expect(screen.getByRole("button", { name: cancel })).toBeTruthy();
    unmount(); cleanup();

    const failureApi = fakeApi({ installed: [installedPlugin] });
    vi.mocked(failureApi.pluginInstall).mockRejectedValueOnce(new Error(PluginCatalogErrorReasons.updatePreserved));
    render(<PluginsPanel api={failureApi} t={translate} />);
    await openInstalledPreview(failureApi);
    fireEvent.submit(screen.getByRole("button", { name: translate("settings.plugins.update") }).closest("form")!);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("button", { name: back })).toBeNull();
    expect(screen.getByRole("button", { name: review })).toBeTruthy();
    expect(screen.getByRole("button", { name: cancel })).toBeTruthy();
    unmount(); cleanup();

    const formApi = fakeApi();
    vi.mocked(formApi.pluginPreview).mockResolvedValue({ ...preview, replacing: true });
    vi.mocked(formApi.pluginInstall).mockRejectedValueOnce(new Error(PluginCatalogErrorReasons.previewExpired));
    render(<InstallDialog api={formApi} t={translate} market={false} source={preview.source} installed={installedPlugin} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: translate("settings.plugins.preview") }));
    await screen.findByTestId("plugin-preview-summary");
    fireEvent.submit(screen.getByRole("button", { name: translate("settings.plugins.update") }).closest("form")!);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByRole("button", { name: back })).toBeTruthy();
    expect(screen.getByRole("button", { name: reload })).toBeTruthy();
    expect(screen.getByRole("button", { name: cancel })).toBeTruthy();
  });
  it("navigates to contributed skills and hides navigation without a callback", async () => {
    const item = installed();
    const navigate = vi.fn();
    const { unmount } = render(<PluginsPanel api={fakeApi({ installed: [item] })} t={t} onNavigateSection={navigate} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Plugin details Helper" }))[0]);
    fireEvent.click(screen.getByRole("button", { name: "View contributed skills" }));
    expect(navigate).toHaveBeenCalledWith("skills");
    unmount(); cleanup();
    render(<PluginsPanel api={fakeApi({ installed: [item] })} t={t} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "Plugin details Helper" }))[0]);
    expect(screen.queryByRole("button", { name: "View contributed skills" })).toBeNull();
  });
  it("shows action-specific toggle notices in both locales", async () => {
    const item = installed({ id: "installed-helper", title: "Helper" });
    const api = fakeApi({ installed: [item], inventory: [{ id: "installed-helper", title: "Helper", core: false, client: false, toggleable: true, state: "active" as const, via: "default" as const }] });
    const { unmount } = render(<PluginsPanel api={api} t={createT("zh-CN")} />);
    fireEvent.click((await screen.findAllByRole("switch", { name: "启用 Helper" }))[0]);
    expect(await screen.findByText("已停用 Helper。新会话不再加载，已有会话结束时释放资源。")).toBeTruthy();
    unmount(); cleanup();
    const englishItem = installed({ id: "installed-helper", title: "Helper" });
    const english = fakeApi({ installed: [englishItem], inventory: [{ id: "installed-helper", title: "Helper", core: false, client: false, toggleable: true, state: "active" as const, via: "default" as const }] });
    render(<PluginsPanel api={english} t={createT("en-US")} />);
    fireEvent.click(await screen.findByRole("switch", { name: "Enable Helper" }));
    expect(await screen.findByText("Disabled Helper. New chats won’t load it. Existing resources are released when their chats end.")).toBeTruthy();
  });
  it("paginates the discover list and resets the page when the query or market filter changes", async () => {
    const entries = Array.from({ length: 40 }, (_, index) => ({ name: `Helper ${index}`, description: `Review step ${index}`, source: preview.source }));
    const api = fakeApi({ markets: [{ id: "one", title: "Market", source: { url: "https://git.example.org/one.git" }, updatedAt: "2026-01-01", entries }] });
    render(<PluginsPanel api={api} t={t} />);
    await screen.findByText("Core");
    fireEvent.click(screen.getByRole("button", { name: "Discover" }));
    expect(screen.getByText("Helper 0")).toBeTruthy();
    expect(screen.queryByText("Helper 24")).toBeNull();
    expect(screen.getByText("Showing 24 of 40 plugins")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(screen.getByText("Helper 39")).toBeTruthy();
    expect(screen.queryByText(/Showing/)).toBeNull();
    // Changing the query resets pagination: clearing the broad filter again shows only the first page.
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Helper 3" } });
    await screen.findByText("Helper 3");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
    expect(screen.getByText("Helper 0")).toBeTruthy();
    expect(screen.queryByText("Helper 39")).toBeNull();
    expect(screen.getByText("Showing 24 of 40 plugins")).toBeTruthy();
  });
  it("polls while a market sync is in flight and stops once it settles", async () => {
    const settled = { id: "one", title: "Market", source: { url: "https://git.example.org/one.git" }, updatedAt: "2026-01-01", entries: [{ name: "Arrived helper", description: "Fresh", source: preview.source }] };
    let calls = 0;
    const api = fakeApi();
    vi.mocked(api.pluginCatalogSnapshot).mockImplementation(async () => {
      calls += 1;
      return { markets: [calls === 1 ? { ...settled, updatedAt: "", entries: [], syncing: true } : settled], installed: [], inventory: [] };
    });
    vi.useFakeTimers();
    render(<PluginsPanel api={api} t={t} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    fireEvent.click(screen.getByRole("button", { name: "Discover" }));
    expect(screen.getAllByText(/Syncing marketplace sources/).length).toBeGreaterThan(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(api.pluginCatalogSnapshot).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Arrived helper")).toBeTruthy();
    expect(screen.queryAllByText(/Syncing marketplace sources/)).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(api.pluginCatalogSnapshot).toHaveBeenCalledTimes(2);
  });
});
