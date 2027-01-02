// @vitest-environment jsdom
// QA 独立验证（G-17）：设计复核 B-1/H-1/H-5 的行为钉。
// B-1：宿主发出单数组件类别（skill/command/…），渲染层必须映射到签收
// 文案，不得把原始值当标签；逐行标签以 copy-v1 readySkill/readyCommand/
// readyRuntime 为准（en 单数 Skill/Command，N-7/R-7），逐字相等断言。
// 覆盖预览行、跳过行、unsupported 单数值与卸载弹窗的无调用名聚合组件。
// H-1：安装弹窗操作行必须在滚动正文之外（交接「正文滚动，退出与提交区
// 固定」），错误行出现时同样固定——jsdom 无布局，用结构契约钉住。
// H-5：安装/停用/卸载后显示按动作提示（installedOK/deactivatedPlugin/
// removedPlugin，copy-v1 逐字），不再是通用 applyHint。
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { InstalledPlugin, InstallPreview, PluginCatalogApi } from "../../../../../shared/pluginCatalogIpc";
import { PluginCatalogErrorReasons } from "../../../../../shared/pluginCatalogIpc";
import { PluginsPanel } from "./PluginsPanel";
import { InstallDialog } from "./InstallDialog";
import { UninstallDialog } from "./UninstallDialog";
import { createT } from "../../../lib/i18n";

afterEach(cleanup);
const preview: InstallPreview = {
  token: "preview", id: "installed-helper", name: "helper", title: "Helper", description: "Review changes",
  version: "1.4.0", format: "bundle", components: ["skills", "commands", "mcpServers"], unsupported: ["dependencies"],
  installable: true, source: { url: "https://git.example.org/team/plugins.git", path: "." }, commit: "a".repeat(40),
  replacing: false, manifest: { chosen: "plugin.json", candidates: ["plugin.json"], ignored: [] },
  loadable: [
    { kind: "skill", file: "skills/review/SKILL.md", invocation: "/review" },
    { kind: "command", file: "commands/release.md", invocation: "/release" },
    { kind: "mcpServers", file: "" },
  ],
  skipped: [{ kind: "skill", file: "skills/broken/SKILL.md", reason: "required-empty" }],
};
const installed = (overrides: Partial<InstalledPlugin> = {}): InstalledPlugin => {
  const { token: _token, replacing: _replacing, ...rest } = preview;
  return { ...rest, installedAt: "2026-12-30", ...overrides };
};
function fakeApi(): PluginCatalogApi {
  return {
    pluginCatalogSnapshot: vi.fn(async () => ({ markets: [], installed: [installed()], inventory: [
      { id: "installed-helper", title: "Helper", core: false, client: false, toggleable: true, state: "active" as const, via: "default" as const },
    ] })),
    pluginMarketAdd: vi.fn(async () => undefined), pluginMarketRefresh: vi.fn(async () => undefined), pluginMarketRemove: vi.fn(async () => undefined),
    pluginPreview: vi.fn(async () => preview), pluginInstall: vi.fn(async () => undefined), pluginDiscard: vi.fn(async () => undefined),
    pluginUninstall: vi.fn(async () => undefined), pluginSetEnabled: vi.fn(async () => undefined),
  };
}
const openPreview = async (t: (key: string) => string) => {
  const api = fakeApi();
  render(<InstallDialog api={api} t={t} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: t("settings.plugins.preview") }));
  await screen.findByTestId("plugin-preview-summary");
  return screen.getByTestId("plugin-install-dialog");
};

describe("QA B-1 component-kind labels render signed-off copy", () => {
  // copy-v1.md:266-268 readySkill/readyCommand/readyRuntime 是逐行标签的
  // 签收文案（en 为单数 Skill/Command）。逐字相等断言：漂回复数
  // （Skills/Commands/快捷命令）即失败（N-7/R-7）。
  it.each([
    ["zh-CN", "技能", "命令", "工具服务器", "插件依赖"],
    ["en-US", "Skill", "Command", "Tool servers", "Plugin dependencies"],
  ] as const)("renders the exact approved label for each singular kind in the %s preview", async (lang, skill, command, servers, dependencies) => {
    const dialog = await openPreview(createT(lang));
    const items = [...dialog.querySelectorAll("ul[aria-label] li")];
    const labelOf = (file: string): string =>
      items.find((li) => li.querySelector("code")?.textContent === file)!.querySelector("span")!.textContent!;
    expect(labelOf("skills/review/SKILL.md")).toBe(skill);
    expect(labelOf("commands/release.md")).toBe(command);
    // 跳过行同为单数 skill 类别，标签一致。
    expect(labelOf("skills/broken/SKILL.md")).toBe(skill);
    // Y-2 / F-16 裁定：代码单元格只放路径或调用名；file 为空的聚合行不渲染
    // <code>，类别只由右侧本地化标签承担一次，原始类别标记不作独立可见记号。
    const codeTexts = items.map((li) => li.querySelector("code")?.textContent ?? null);
    expect(codeTexts.filter((text) => text === null)).toHaveLength(1);
    expect(codeTexts).not.toContain("mcpServers");
    const aggregate = items.find((li) => li.querySelector("code") === null)!;
    expect(aggregate).toBeTruthy();
    expect(aggregate.querySelectorAll("code")).toHaveLength(0);
    expect(aggregate.querySelectorAll("span")).toHaveLength(1);
    expect(aggregate.querySelector("span")!.textContent).toBe(servers);
    // 单数宿主值不得作为可见标签出现（文件路径中的 skills/ 目录除外）。
    const labels = items.map((li) => {
      const spans = li.querySelectorAll("span");
      expect(spans).toHaveLength(1);
      return spans[0]!.textContent!;
    });
    expect(labels.filter((text) => text === servers)).toHaveLength(1);
    expect(labels.filter((text) => text === skill)).toHaveLength(2);
    expect(labels.filter((text) => text === command)).toHaveLength(1);
    expect(labels).not.toContain("skill");
    expect(labels).not.toContain("command");
    expect(labels).not.toContain("mcpServers");
    const walker = document.createTreeWalker(dialog, NodeFilter.SHOW_TEXT);
    let textNode: Node | null;
    while ((textNode = walker.nextNode())) {
      const text = textNode.textContent?.trim() ?? "";
      expect(text, `raw aggregate token: ${text}`).not.toMatch(/^(?:mcpServers|hooks|lspServers|skills|commands)$/);
      expect(text).not.toMatch(/^settings\.[A-Za-z]/);
    }
    expect(dialog.textContent).toContain(dependencies);
    expect(dialog.textContent).not.toMatch(/:\s*dependencies/);
  });

  it.each([
    ["zh-CN", "原生运行时"],
    ["en-US", "Native runtime"],
  ] as const)("renders the exact approved runtime label in the %s native preview", async (lang, runtime) => {
    const api = fakeApi();
    vi.mocked(api.pluginPreview).mockResolvedValue({
      ...preview, format: "native", components: ["runtime"], unsupported: [], manifest: undefined,
      loadable: [{ kind: "runtime", file: "dist/index.js" }], skipped: [],
    });
    const t = createT(lang);
    render(<InstallDialog api={api} t={t} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: t("settings.plugins.preview") }));
    await screen.findByTestId("plugin-preview-summary");
    const dialog = screen.getByTestId("plugin-install-dialog");
    const item = [...dialog.querySelectorAll("ul[aria-label] li")].find((li) => li.querySelector("code")?.textContent === "dist/index.js")!;
    expect(item.querySelector("span")!.textContent).toBe(runtime);
    expect(item.querySelector("span")!.textContent).not.toBe("runtime");
  });

  it("renders copy for an aggregate component without invocation or file in the uninstall dialog", () => {
    const t = createT("zh-CN");
    render(<UninstallDialog plugin={installed()} t={t} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    const dialog = screen.getByTestId("plugin-uninstall-dialog");
    expect(dialog.textContent).toContain("工具服务器");
    const items = [...dialog.querySelectorAll("li code")].map((node) => node.textContent);
    expect(items).not.toContain("mcpServers");
  });
});

// Y-2 / F-16：无文件行（跳过行与聚合可加载行）不渲染 <code>，右侧标签恰一次；
// 有文件行保留路径 <code> 且标签在其右侧。覆盖预览与已安装行展开两处。
describe("QA Y-2 file-less component rows have no code cell and exactly one label", () => {
  const filelessSkipped = [
    { kind: "skills", file: undefined, reason: "unsafe-path" },
    { kind: "commands", file: "", reason: "missing-component" },
    { kind: "mcpServers", file: undefined, reason: "invalid-config" },
    { kind: "hooks", file: undefined, reason: "invalid-config" },
    { kind: "lspServers", file: undefined, reason: "invalid-config" },
  ] as const;
  const aggregateLoadable = [
    { kind: "mcpServers", file: "" },
    { kind: "hooks", file: "" },
    { kind: "lspServers", file: "" },
    { kind: "agents", file: "" },
  ] as const;
  const y2Preview: InstallPreview = {
    ...preview,
    unsupported: [],
    loadable: [
      { kind: "skill", file: "skills/review/SKILL.md", invocation: "/review" },
      ...aggregateLoadable.map((item) => ({ ...item })),
    ],
    skipped: [
      ...filelessSkipped.map((item) => ({ ...item })),
      { kind: "command", file: "commands/broken.md", reason: "invalid-config" },
    ],
  };

  const checkSummaryRows = (root: HTMLElement, t: (key: string) => string) => {
    const lists = [...root.querySelectorAll("ul[aria-label]")];
    expect(lists).toHaveLength(2);
    const loadableList = root.querySelector(`ul[aria-label="${t("settings.plugins.preview.loadable")}"]`)!;
    const skippedList = root.querySelector(`ul[aria-label="${t("settings.plugins.preview.skipped")}"]`)!;
    expect(loadableList).toBeTruthy();
    expect(skippedList).toBeTruthy();
    const loadableItems = [...loadableList.querySelectorAll("li")];
    const skippedItems = [...skippedList.querySelectorAll("li")];
    expect(loadableItems).toHaveLength(y2Preview.loadable!.length);
    expect(skippedItems).toHaveLength(y2Preview.skipped!.length);

    // 有文件的行：<code> 恰为路径，且恰有一个右侧本地化标签，标签在 <code> 之后。
    for (const [row, expectedFile, expectedLabel] of [
      [loadableItems[0]!, "skills/review/SKILL.md", t("settings.plugins.readySkill")],
      [skippedItems[5]!, "commands/broken.md", t("settings.plugins.readyCommand")],
    ] as const) {
      const code = row.querySelector("code");
      expect(code?.textContent).toBe(expectedFile);
      expect(row.querySelectorAll("span")).toHaveLength(1);
      const labelSpan = row.querySelector("span")!;
      expect(labelSpan.textContent).toBe(expectedLabel);
      expect(code!.compareDocumentPosition(labelSpan) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }

    // file 为空的行：零 <code>，整行只有一处本地化标签（无重复标签文本）。
    const filelessExpected = [
      ...aggregateLoadable.map((item) => t(`settings.plugins.component.${item.kind}`)),
      t("settings.plugins.readySkill"), // skills → 技能 / Skill
      t("settings.plugins.readyCommand"), // commands → 命令 / Command
      t("settings.plugins.component.mcpServers"),
      t("settings.plugins.component.hooks"),
      t("settings.plugins.component.lspServers"),
    ];
    const filelessRows = [...loadableItems.slice(1), ...skippedItems.slice(0, 5)];
    expect(filelessRows).toHaveLength(filelessExpected.length);
    filelessRows.forEach((row, index) => {
      expect(row.querySelectorAll("code")).toHaveLength(0);
      expect(row.querySelectorAll("span")).toHaveLength(1);
      expect(row.querySelector("span")!.textContent).toBe(filelessExpected[index]);
      const labelMatches = [...row.querySelectorAll("span, p, code")].filter((node) => node.textContent === filelessExpected[index]);
      expect(labelMatches, `label occurrences for ${filelessExpected[index]}`).toHaveLength(1);
    });
    // 原始类别标记从不出现在任何 <code> 或独立文本节点中。
    for (const code of root.querySelectorAll("code")) {
      expect(["mcpServers", "hooks", "lspServers", "skills", "commands", "agents"]).not.toContain(code.textContent);
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const text = node.textContent?.trim() ?? "";
      expect(["mcpServers", "hooks", "lspServers"]).not.toContain(text);
      expect(text).not.toMatch(/^settings\.[A-Za-z]/);
    }
  };

  it.each([["zh-CN"], ["en-US"]] as const)("renders file-less and file-backed rows per Y-2 in the %s preview", async (lang) => {
    const t = createT(lang);
    const api = fakeApi();
    vi.mocked(api.pluginPreview).mockResolvedValue(y2Preview);
    render(<InstallDialog api={api} t={t} market={false} source={y2Preview.source} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: t("settings.plugins.preview") }));
    const summary = await screen.findByTestId("plugin-preview-summary");
    checkSummaryRows(summary, t);
  });

  it.each([["zh-CN"], ["en-US"]] as const)("renders file-less and file-backed rows per Y-2 on an installed %s row expansion", async (lang) => {
    const t = createT(lang);
    const brokenInstalled = installed({ ...y2Preview, installable: true, blocked: undefined } as Partial<InstalledPlugin>);
    const api = fakeApi();
    vi.mocked(api.pluginCatalogSnapshot).mockResolvedValue({
      markets: [], installed: [brokenInstalled],
      inventory: [{ id: brokenInstalled.id, title: brokenInstalled.title, core: false, client: false, toggleable: true, state: "active", via: "default" }],
    });
    render(<PluginsPanel api={api} t={t} />);
    fireEvent.click(await screen.findByRole("button", { name: `${t("settings.plugins.details")} ${brokenInstalled.title}` }));
    const summary = await screen.findByTestId("plugin-preview-summary");
    checkSummaryRows(summary, t);
  });
});

describe("QA H-1 action row stays fixed outside the scrolling body", () => {
  it("keeps the action row outside the scroll container after a preview loads", async () => {
    const dialog = await openPreview(createT("zh-CN"));
    const install = screen.getByRole("button", { name: "安装插件" });
    const scroller = dialog.querySelector(".overflow-y-auto")!;
    expect(scroller).toBeTruthy();
    expect(scroller.contains(install)).toBe(false);
    expect(dialog.contains(install)).toBe(true);
  });

  it("keeps the action row outside the scroll container when an error line is present", async () => {
    const api = fakeApi();
    vi.mocked(api.pluginInstall).mockRejectedValueOnce(new Error(`${PluginCatalogErrorReasons.previewExpired} Preview the repository again.`));
    render(<InstallDialog api={api} t={createT("zh-CN")} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "读取插件信息" }));
    await screen.findByTestId("plugin-preview-summary");
    fireEvent.submit(screen.getByRole("button", { name: "安装插件" }).closest("form") ?? screen.getByRole("button", { name: "安装插件" }));
    await screen.findByRole("alert");
    const dialog = screen.getByTestId("plugin-install-dialog");
    const reload = screen.getByRole("button", { name: "重新读取" });
    const scroller = dialog.querySelector(".overflow-y-auto")!;
    expect(scroller.contains(reload)).toBe(false);
    expect(scroller.contains(screen.getByRole("button", { name: "取消" }))).toBe(false);
    expect(dialog.contains(reload)).toBe(true);
  });
});

describe("QA H-5 per-action notices replace the generic applyHint", () => {
  const noticeOf = async (action: (api: PluginCatalogApi) => Promise<void>, text: string | RegExp) => {
    const api = fakeApi();
    render(<PluginsPanel api={api} t={createT("zh-CN")} />);
    await screen.findByRole("switch", { name: "启用 Helper" });
    await action(api);
    const notice = await screen.findByText(text);
    expect(notice.closest("[role=status]") ?? notice).toBeTruthy();
    return notice;
  };

  it("shows the signed-off installed notice after an install", async () => {
    const api = fakeApi();
    vi.mocked(api.pluginCatalogSnapshot).mockResolvedValue({ markets: [], installed: [], inventory: [] });
    render(<PluginsPanel api={api} t={createT("zh-CN")} />);
    fireEvent.click(await screen.findByRole("button", { name: "从仓库安装" }));
    // 面板入口无预填来源：先填地址再读取预览。
    fireEvent.change(await screen.findByRole("textbox", { name: "Git 仓库地址" }), { target: { value: preview.source.url } });
    fireEvent.click(screen.getByRole("button", { name: "读取插件信息" }));
    await screen.findByTestId("plugin-preview-summary");
    fireEvent.click(screen.getByRole("button", { name: "安装插件" }));
    await waitFor(() => expect(api.pluginInstall).toHaveBeenCalledWith("preview"));
    const notice = await screen.findByText("已安装 Helper。已启用的能力会在新会话加载。");
    expect(notice).toHaveAttribute("role", "status");
  });

  it("shows the signed-off deactivated notice after toggling a plugin off", async () => {
    const notice = await noticeOf(async (api) => {
      fireEvent.click(screen.getByRole("switch", { name: "启用 Helper" }));
      await waitFor(() => expect(api.pluginSetEnabled).toHaveBeenCalledWith("installed-helper", false));
    }, "已停用 Helper。新会话不再加载，已有会话结束时释放资源。");
    expect(notice.textContent).toBe("已停用 Helper。新会话不再加载，已有会话结束时释放资源。");
  });

  it("shows the signed-off removed notice naming the managed copy after uninstall", async () => {
    const notice = await noticeOf(async (api) => {
      fireEvent.click(screen.getAllByRole("button", { name: "插件详情 Helper" })[0]);
      fireEvent.click(screen.getByRole("button", { name: "卸载" }));
      fireEvent.click(await screen.findByRole("button", { name: "确认卸载" }));
      await waitFor(() => expect(api.pluginUninstall).toHaveBeenCalledWith("installed-helper"));
    }, /已移除 Helper 的受管副本。新会话将不再加载/);
    expect(notice.textContent).toContain("/review");
    expect(notice.textContent).not.toContain("变更在新会话生效");
  });
});
