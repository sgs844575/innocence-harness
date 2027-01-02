// @vitest-environment jsdom
// QA 独立验证（G-17）：插件导入交互的中文文案、忙锁与卸载确认。
// 过期预览必须用真实 catalog 句（"Install preview expired. Preview the repository
// again."）映射到「预览已过期」+ 重新读取，而非更新失败文案（AC-4/AC-5）。
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InstalledPlugin, InstallPreview, PluginCatalogApi, PluginSettingsSnapshot } from "../../../../../shared/pluginCatalogIpc";
import { PluginCatalogErrorReasons } from "../../../../../shared/pluginCatalogIpc";
import { PluginsPanel } from "./PluginsPanel";
import { InstallDialog } from "./InstallDialog";
import { pluginCatalogZh } from "../../../lib/pluginCatalogI18n";

afterEach(() => { cleanup(); vi.useRealTimers(); });
const t = (key: string) => pluginCatalogZh[key as keyof typeof pluginCatalogZh] ?? key;
const preview: InstallPreview = { token: "preview", id: "installed-test", name: "helper", title: "Helper", description: "Review changes", version: "1.0", format: "bundle", components: ["skills"], unsupported: [], installable: true, source: { url: "https://git.example.org/team/plugins.git", path: "." }, commit: "a".repeat(40), replacing: false, manifest: { chosen: "plugin.json", candidates: ["plugin.json"], ignored: [] }, loadable: [{ kind: "skill", file: "skills/review/SKILL.md", invocation: "/review" }], skipped: [] };
const installed = (overrides: Partial<InstalledPlugin> = {}): InstalledPlugin => {
  const { token: _token, replacing: _replacing, ...rest } = preview;
  return { ...rest, installedAt: "2026-12-30", ...overrides };
};
function fakeApi(snapshot?: Partial<PluginSettingsSnapshot>): PluginCatalogApi {
  return {
    pluginCatalogSnapshot: vi.fn(async () => ({ markets: [], installed: [], inventory: [
      { id: "helper", title: "Helper", core: false, client: false, toggleable: true, state: "active" as const, via: "default" as const },
    ], ...snapshot })),
    pluginMarketAdd: vi.fn(async () => undefined), pluginMarketRefresh: vi.fn(async () => undefined), pluginMarketRemove: vi.fn(async () => undefined),
    pluginPreview: vi.fn(async () => preview), pluginInstall: vi.fn(async () => undefined), pluginDiscard: vi.fn(async () => undefined),
    pluginUninstall: vi.fn(async () => undefined), pluginSetEnabled: vi.fn(async () => undefined),
  };
}

describe("QA plugin import zh copy and busy lock", () => {
  it("maps the real expired catalog sentence to the zh expired copy with a reload action, not the update-failed copy", async () => {
    const api = fakeApi();
    vi.mocked(api.pluginInstall).mockRejectedValueOnce(new Error(`${PluginCatalogErrorReasons.previewExpired} Preview the repository again.`));
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "读取插件信息" }));
    await screen.findByText("Helper");
    const submit = screen.getByRole("button", { name: "安装插件" });
    await waitFor(() => expect(submit).not.toBeDisabled());
    fireEvent.submit(submit.closest("form")!);
    await waitFor(() => expect(api.pluginInstall).toHaveBeenCalledWith("preview"));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("预览已过期");
    expect(alert).not.toHaveTextContent("更新失败");
    expect(alert).not.toHaveTextContent("旧版");
    const reload = screen.getByRole("button", { name: "重新读取" });
    expect(reload).toBeTruthy();
    fireEvent.click(reload);
    await screen.findByText("Helper");
    expect(api.pluginPreview).toHaveBeenCalledTimes(2);
  });

  it("keeps the zh update-failed copy distinct from the expired copy", async () => {
    const api = fakeApi();
    const kept = installed({ version: "1.3.0", commit: "b".repeat(40) });
    vi.mocked(api.pluginInstall).mockRejectedValueOnce(new Error(PluginCatalogErrorReasons.updatePreserved));
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} installed={kept} onClose={vi.fn()} onChanged={vi.fn()} />);
    vi.mocked(api.pluginPreview).mockResolvedValueOnce({ ...preview, replacing: true });
    fireEvent.click(await screen.findByRole("button", { name: "读取插件信息" }));
    await screen.findByText("确认更新内容");
    await waitFor(() => expect(screen.getByRole("button", { name: "确认更新" })).toBeEnabled());
    fireEvent.submit(screen.getByRole("button", { name: "确认更新" }).closest("form")!);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("更新失败");
    // S-1 签收文案（copy-v1.md:284）：单行、含保留的旧版本号，无次级「重新读取」行。
    expect(alert.textContent).toContain(`更新失败。旧版 ${kept.version} 和原启停状态已保留。`);
    expect(alert).not.toHaveTextContent("重新读取");
    expect(alert).not.toHaveTextContent("预览已过期");
    // 该状态提供的动作是相邻「重新核对」按钮（copy-v1.md:285）；reFetch 属于过期预览态。
    expect(screen.getByRole("button", { name: "重新核对" })).toBeTruthy();
  });

  it("locks a pending uninstall against a second submit and keeps the confirm disabled while busy", async () => {
    let finish!: () => void;
    const api = fakeApi({ installed: [installed()] });
    vi.mocked(api.pluginUninstall).mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<PluginsPanel api={api} t={t} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "插件详情 Helper" }))[0]);
    fireEvent.click(screen.getByRole("button", { name: "卸载" }));
    const dialog = await screen.findByRole("dialog", { name: "卸载 Helper？" });
    const confirm = screen.getByRole("button", { name: "确认卸载" });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(api.pluginUninstall).toHaveBeenCalledTimes(1);
    expect(api.pluginUninstall).toHaveBeenCalledWith("installed-test");
    // 忙时确认按钮禁用并显示进行中文案，Esc 不关闭。
    await waitFor(() => expect(screen.getByRole("button", { name: "正在卸载…" })).toBeDisabled());
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.getByRole("dialog", { name: "卸载 Helper？" })).toBeTruthy();
    await act(async () => { finish(); });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("states the uninstall object, leaving components and preserved data in zh", async () => {
    const api = fakeApi({ installed: [installed()] });
    render(<PluginsPanel api={api} t={t} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "插件详情 Helper" }))[0]);
    fireEvent.click(screen.getByRole("button", { name: "卸载" }));
    const dialog = await screen.findByRole("dialog", { name: "卸载 Helper？" });
    expect(dialog.textContent).toContain("仅移除此受管副本、安装记录及相关临时文件");
    expect(dialog.textContent).toContain("/review");
    expect(dialog.textContent).toContain("保留来源、手动安装目录与用户数据");
    expect(dialog.textContent).toContain("新会话不再加载下列能力");
    expect(api.pluginUninstall).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.pluginUninstall).not.toHaveBeenCalled();
  });
});
