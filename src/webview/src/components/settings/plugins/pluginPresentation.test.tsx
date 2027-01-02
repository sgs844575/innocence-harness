// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { InstalledPlugin, InstallPreview, LoadableComponent } from "../../../../../shared/pluginCatalogIpc";
import { createT } from "../../../lib/i18n";
import { pluginCatalogEn, pluginCatalogZh } from "../../../lib/pluginCatalogI18n";
import { PluginPreviewSummary } from "./PluginPreviewSummary";
import { PluginsPanel } from "./PluginsPanel";
import { UninstallDialog } from "./UninstallDialog";
import { pluginComponentLabel } from "./pluginPresentation";

afterEach(cleanup);
const HOST_SENTENCE = "Invalid installation: No valid plugin manifest or package descriptor found.";
// protocol.ts 的 LoadableComponent 联合类型，加 metadata.ts 的复数跳过类别、
// 不支持声明与 manager.ts 的损坏安装自由文本所覆盖的标识符。
const KIND_LABELS = [
  { kind: "skill", key: "settings.plugins.readySkill", labels: ["技能", "Skill"] },
  { kind: "skills", key: "settings.plugins.readySkill", labels: ["技能", "Skill"] },
  { kind: "command", key: "settings.plugins.readyCommand", labels: ["命令", "Command"] },
  { kind: "commands", key: "settings.plugins.readyCommand", labels: ["命令", "Command"] },
  { kind: "runtime", key: "settings.plugins.readyRuntime", labels: ["原生运行时", "Native runtime"] },
  { kind: "mcpServers", key: "settings.plugins.component.mcpServers", labels: ["工具服务器", "Tool servers"] },
  { kind: "agents", key: "settings.plugins.component.agents", labels: ["子代理", "Subagents"] },
  { kind: "hooks", key: "settings.plugins.component.hooks", labels: ["生命周期钩子", "Lifecycle hooks"] },
  { kind: "lspServers", key: "settings.plugins.component.lspServers", labels: ["语言服务器", "Language servers"] },
  { kind: "apps", key: "settings.plugins.component.apps", labels: ["平台账号连接器", "Host account connectors"] },
  { kind: "outputStyles", key: "settings.plugins.component.outputStyles", labels: ["输出样式", "Output styles"] },
  { kind: "dependencies", key: "settings.plugins.component.dependencies", labels: ["插件依赖", "Plugin dependencies"] },
  { kind: "buildRequired", key: "settings.plugins.component.buildRequired", labels: ["需要先构建运行文件", "Runtime build required"] },
] as const;
const LOADABLE_KINDS = ["skill", "command", "runtime", "mcpServers", "agents", "hooks", "lspServers"] as const;
const SKIPPED_KINDS = ["skill", "command", "skills", "commands", "agents", "mcpServers", "hooks", "lspServers", "runtime"] as const;
const UNKNOWN_KINDS = ["futureComponent", "constructor", "toString", "hasOwnProperty"] as const;
const preview: InstallPreview = {
  token: "preview", id: "installed-helper", name: "helper", title: "Helper", description: "Review changes",
  version: "1.0.0", format: "bundle", components: ["skills"], installable: true,
  source: { url: "https://git.example.org/team/plugins.git", path: "." }, commit: "1".repeat(40), replacing: false,
  unsupported: [HOST_SENTENCE, ...KIND_LABELS.map(({ kind }) => kind), "mcpServers: invalid configuration", ...UNKNOWN_KINDS],
  loadable: LOADABLE_KINDS.map((kind) => ({ kind, file: "" })),
  skipped: SKIPPED_KINDS.map((kind) => ({ kind, file: undefined, reason: "invalid-config" })),
};
const installed = (): InstalledPlugin => {
  const { token: _token, replacing: _replacing, ...metadata } = preview;
  return { ...metadata, installedAt: "2026-12-30" };
};
const locales = [["zh-CN", 0], ["en-US", 1]] as const;

function expectNoRawLabels(root: HTMLElement): void {
  expect(root.textContent).not.toMatch(/settings\.[A-Za-z]/);
  const kinds: readonly string[] = [...KIND_LABELS.map(({ kind }) => kind), ...UNKNOWN_KINDS];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const text = node.textContent?.trim() ?? "";
    expect(text, `raw kind token: ${text}`).not.toMatch(/^[a-z][A-Za-z0-9]*(Servers|Hooks)?$/);
    expect(kinds, `raw kind token: ${text}`).not.toContain(text);
  }
}

function expectEveryKindLabel(root: HTMLElement, localeIndex: number, kinds: readonly (typeof KIND_LABELS)[number][] = KIND_LABELS): void {
  for (const { labels } of kinds) expect(root.textContent).toContain(labels[localeIndex]);
  expect(root.textContent).toContain(localeIndex === 0 ? "其他组件" : "Other component");
  expectNoRawLabels(root);
}

describe("plugin component presentation", () => {
  it("provides the localized generic component label in both locales", () => {
    expect(pluginCatalogZh["settings.plugins.component.other"]).toBe("其他组件");
    expect(pluginCatalogEn["settings.plugins.component.other"]).toBe("Other component");
  });

  it.each(KIND_LABELS)("$kind has an owned dictionary entry in both locales", ({ key, labels }) => {
    expect(Object.hasOwn(pluginCatalogZh, key)).toBe(true);
    expect(Object.hasOwn(pluginCatalogEn, key)).toBe(true);
    expect(pluginCatalogZh[key]).toBe(labels[0]);
    expect(pluginCatalogEn[key]).toBe(labels[1]);
  });

  it.each(locales)("keeps host free text verbatim and maps only identifier-shaped kinds in %s", (lang) => {
    const t = createT(lang);
    expect(pluginComponentLabel(HOST_SENTENCE, t)).toBe(HOST_SENTENCE);
    expect(pluginComponentLabel("mcpServers: invalid configuration", t)).toBe(t("settings.plugins.component.mcpServers"));
    for (const kind of UNKNOWN_KINDS) expect(pluginComponentLabel(kind, t)).toBe(t("settings.plugins.component.other"));
  });

  it.each(locales)("preview summary renders host sentences, all catalog kinds and an unknown identifier safely in %s", (lang, index) => {
    render(<PluginPreviewSummary preview={preview} t={createT(lang)} />);
    const summary = screen.getByTestId("plugin-preview-summary");
    expect(summary.textContent).toContain(HOST_SENTENCE);
    expectEveryKindLabel(summary, index);
  });

  it.each(locales)("installed row expansion renders host sentences and component kinds safely in %s", async (lang, index) => {
    const api = {
      pluginCatalogSnapshot: vi.fn(async () => ({ markets: [], installed: [installed()], inventory: [
        { id: preview.id, title: preview.title, core: false, client: false, toggleable: true, state: "active" as const, via: "default" as const },
      ] })),
      pluginMarketAdd: vi.fn(async () => undefined), pluginMarketRefresh: vi.fn(async () => undefined), pluginMarketRemove: vi.fn(async () => undefined),
      pluginPreview: vi.fn(async () => preview), pluginInstall: vi.fn(async () => undefined), pluginDiscard: vi.fn(async () => undefined),
      pluginUninstall: vi.fn(async () => undefined), pluginSetEnabled: vi.fn(async () => undefined),
    };
    render(<PluginsPanel api={api} t={createT(lang)} />);
    fireEvent.click(await screen.findByRole("button", { name: `${createT(lang)("settings.plugins.details")} Helper` }));
    const summary = screen.getByTestId("plugin-preview-summary");
    expect(summary.textContent).toContain(HOST_SENTENCE);
    expectEveryKindLabel(summary, index);
  });

  it.each(locales)("uninstall dialog localizes loadable kinds without raw keys or tokens in %s", (lang, index) => {
    const plugin = installed();
    plugin.unsupported = [HOST_SENTENCE, ...KIND_LABELS.map(({ kind }) => kind), ...UNKNOWN_KINDS];
    plugin.loadable = [...LOADABLE_KINDS, ...UNKNOWN_KINDS].map((kind) => ({ kind, file: "" })) as LoadableComponent[];
    render(<UninstallDialog plugin={plugin} t={createT(lang)} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    const dialog = screen.getByTestId("plugin-uninstall-dialog");
    expectEveryKindLabel(dialog, index, KIND_LABELS.filter(({ kind }) => (LOADABLE_KINDS as readonly string[]).includes(kind)));
  });
});
