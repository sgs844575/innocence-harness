// @vitest-environment jsdom
// QA 独立验证（G-17 · 第二轮）：X-1 组件级失败行（file 为空的 skipped 行）
// 必须显示签收的类别标签而非原始宿主 token。目录包对整类组件失败发复数
// kind（metadata.ts componentIssue：skills/commands/agents/mcpServers/hooks/
// lspServers），pluginPresentation 须把复数映射到 ready/component 键。
// 经 InstallDialog 与 UninstallDialog 用生产 createT 双语渲染断言。
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import type { InstalledPlugin, InstallPreview, PluginCatalogApi, SkippedComponent } from "../../../../../shared/pluginCatalogIpc";
import { InstallDialog } from "./InstallDialog";
import { UninstallDialog } from "./UninstallDialog";
import { createT } from "../../../lib/i18n";

afterEach(cleanup);

// componentIssue 能发出的全部 file-less kind（整类组件读取失败）。
const filelessSkipped: SkippedComponent[] = [
  { kind: "skills", file: undefined, reason: "unsafe-path" },
  { kind: "commands", file: undefined, reason: "missing-component" },
  { kind: "agents", file: undefined, reason: "invalid-config" },
  { kind: "mcpServers", file: undefined, reason: "invalid-config" },
  { kind: "hooks", file: undefined, reason: "invalid-config" },
  { kind: "lspServers", file: undefined, reason: "invalid-config" },
];
const preview: InstallPreview = {
  token: "preview", id: "installed-test", name: "helper", title: "Helper", description: "Review changes", version: "1.0", format: "bundle",
  components: [], unsupported: [], installable: false, blocked: "unsafe-path",
  source: { url: "https://git.example.org/team/plugins.git", path: "." }, commit: "a".repeat(40), replacing: false,
  manifest: { chosen: "plugin.json", candidates: ["plugin.json"], ignored: [] }, loadable: [], skipped: filelessSkipped,
};
const installed: InstalledPlugin = { ...preview, installedAt: "2027-01-01", installable: true, blocked: undefined, components: ["skills"] };
const api = (): PluginCatalogApi => ({
  pluginCatalogSnapshot: vi.fn(async () => ({ markets: [], installed: [], inventory: [] })),
  pluginMarketAdd: vi.fn(async () => undefined), pluginMarketRefresh: vi.fn(async () => undefined), pluginMarketRemove: vi.fn(async () => undefined),
  pluginPreview: vi.fn(async () => preview), pluginInstall: vi.fn(async () => undefined), pluginDiscard: vi.fn(async () => undefined),
  pluginUninstall: vi.fn(async () => undefined), pluginSetEnabled: vi.fn(async () => undefined),
});

// 每个 file-less kind 的签收标签（zh / en）。
const KIND_LABELS: Record<string, [string, string]> = {
  skills: ["技能", "Skill"],
  commands: ["命令", "Command"],
  agents: ["子代理", "Subagents"],
  mcpServers: ["工具服务器", "Tool servers"],
  hooks: ["生命周期钩子", "Lifecycle hooks"],
  lspServers: ["语言服务器", "Language servers"],
};

describe("QA X-1 file-less component failure rows render approved labels", () => {
  it.each([["zh-CN"], ["en-US"]] as const)("InstallDialog renders every file-less kind without raw tokens in %s", async (lang) => {
    const t = createT(lang);
    render(<StrictMode><InstallDialog api={api()} t={t} market={false} source={preview.source} onClose={vi.fn()} onChanged={vi.fn()} /></StrictMode>);
    fireEvent.click(screen.getByRole("button", { name: t("settings.plugins.preview") }));
    const summary = await screen.findByTestId("plugin-preview-summary");
    const index = lang === "zh-CN" ? 0 : 1;
    for (const [kind, labels] of Object.entries(KIND_LABELS)) {
      expect(summary.textContent, `kind=${kind}`).toContain(labels[index]);
    }
    // 原始复数 token 不得作为类别标签出现（file 为空，无路径可辩护）。
    const kindTags = [...summary.querySelectorAll("li span")].map((node) => node.textContent);
    for (const kind of Object.keys(KIND_LABELS)) {
      expect(kindTags, `kind=${kind}`).not.toContain(kind);
    }
    expect(summary.textContent).not.toMatch(/settings\.plugins\./);
  });

  it.each([["zh-CN"], ["en-US"]] as const)("UninstallDialog renders file-less loadable kinds without raw tokens in %s", async (lang) => {
    const t = createT(lang);
    // 卸载弹窗列出将离开的组件；file-less 行回落类别标签。
    const plugin: InstalledPlugin = { ...installed, loadable: filelessSkipped.map((item) => ({ kind: item.kind as never, file: "" })) };
    render(<StrictMode><UninstallDialog plugin={plugin} t={t} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} /></StrictMode>);
    const dialog = screen.getByRole("dialog");
    const index = lang === "zh-CN" ? 0 : 1;
    for (const [kind, labels] of Object.entries(KIND_LABELS)) {
      expect(dialog.textContent, `kind=${kind}`).toContain(labels[index]);
    }
    const codes = [...dialog.querySelectorAll("code")].map((node) => node.textContent);
    for (const kind of Object.keys(KIND_LABELS)) {
      expect(codes, `kind=${kind}`).not.toContain(kind);
    }
    expect(dialog.textContent).not.toMatch(/settings\.plugins\./);
  });
});
