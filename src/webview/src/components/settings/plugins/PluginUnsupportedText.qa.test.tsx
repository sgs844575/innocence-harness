// @vitest-environment jsdom
// QA 独立验证（G-17 · 第三轮）：Y-1 原始 i18n 裸键回归与词典覆盖。
// 1) 损坏安装自由文本 "Invalid installation: …" 在已安装行与预览中按原文
//    显示在本地化引导语之后，输出无任何 /^settings\.[A-Za-z]/ 文本节点（双语）。
// 2) 词典未收录的标识符形态 kind 显示通用标签 component.other（非原始 token、非裸键）。
// 3) 结构化枚举 catalog src 可发出的全部 unsupported / loadable.kind / skipped.kind，
//    断言每个标识符类别在两词典 zhCN / enUS 中都有非键词条，且渲染为非键、非原始值文本。
// 4) UninstallDialog 只渲染 loadable（源码与渲染双重核实）：unsupported 中的损坏安装
//    文本不会到达卸载弹窗。
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { InstalledPlugin, InstallPreview, LoadableComponent, PluginCatalogApi } from "../../../../../shared/pluginCatalogIpc";
import { enUS, zhCN, createT } from "../../../lib/i18n";
import { pluginCatalogEn, pluginCatalogZh } from "../../../lib/pluginCatalogI18n";
import { PluginsPanel } from "./PluginsPanel";
import { InstallDialog } from "./InstallDialog";
import { UninstallDialog } from "./UninstallDialog";
import { PluginPreviewSummary } from "./PluginPreviewSummary";
import { pluginComponentLabel } from "./pluginPresentation";

afterEach(cleanup);

const BROKEN_SENTENCE = "Invalid installation: No valid plugin manifest or package descriptor found.";
const KEY_PATTERN = /^settings\.[A-Za-z]/;

function expectNoRawKeys(root: HTMLElement): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  const offenders: string[] = [];
  while ((node = walker.nextNode())) {
    const text = node.textContent ?? "";
    if (KEY_PATTERN.test(text.trim())) offenders.push(text);
  }
  expect(offenders).toEqual([]);
  expect(root.textContent).not.toMatch(KEY_PATTERN);
}

const basePreview: InstallPreview = {
  token: "preview-y1", id: "installed-broken", name: "broken-helper", title: "Broken Helper", description: "Helper description",
  version: "1.0.0", format: "bundle", components: ["skills"], unsupported: [BROKEN_SENTENCE], installable: false,
  source: { url: "https://git.example.org/team/broken.git", path: "." }, commit: "b".repeat(40), replacing: false,
  manifest: { chosen: "plugin.json", candidates: ["plugin.json"], ignored: [] },
  loadable: [{ kind: "skill", file: "skills/ok/SKILL.md", invocation: "/ok" }],
  skipped: [],
};

function fakeApi(overrides: Partial<InstallPreview> = {}, installedOverrides: Partial<InstalledPlugin> = {}): PluginCatalogApi {
  const preview: InstallPreview = { ...basePreview, ...overrides };
  const { token: _token, replacing: _replacing, ...metadata } = preview;
  const row: InstalledPlugin = { ...metadata, installedAt: "2027-01-01", ...installedOverrides };
  return {
    pluginCatalogSnapshot: vi.fn(async () => ({
      markets: [], installed: [row],
      inventory: [{ id: row.id, title: row.title, core: false, client: false, toggleable: true, state: "active" as const, via: "default" as const }],
    })),
    pluginMarketAdd: vi.fn(async () => undefined), pluginMarketRefresh: vi.fn(async () => undefined), pluginMarketRemove: vi.fn(async () => undefined),
    pluginPreview: vi.fn(async () => preview), pluginInstall: vi.fn(async () => undefined), pluginDiscard: vi.fn(async () => undefined),
    pluginUninstall: vi.fn(async () => undefined), pluginSetEnabled: vi.fn(async () => undefined),
  };
}

describe("QA Y-1 host free text and unknown identifier kinds never render raw keys", () => {
  it.each([["zh-CN"], ["en-US"]] as const)("renders the broken-install sentence verbatim after the localized lead-in on a preview and installed row in %s", async (lang) => {
    const t = createT(lang);
    const api = fakeApi();
    render(<InstallDialog api={api} t={t} market={false} source={basePreview.source} onClose={vi.fn()} onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: t("settings.plugins.preview") }));
    const previewSummary = await screen.findByTestId("plugin-preview-summary");
    expect(previewSummary.textContent).toContain(`${t("settings.plugins.unsupported")}: ${BROKEN_SENTENCE}`);
    expectNoRawKeys(previewSummary);
    cleanup();

    render(<PluginsPanel api={fakeApi()} t={t} />);
    fireEvent.click(await screen.findByRole("button", { name: `${t("settings.plugins.details")} Broken Helper` }));
    const installedSummary = await screen.findByTestId("plugin-preview-summary");
    expect(installedSummary.textContent).toContain(`${t("settings.plugins.unsupported")}: ${BROKEN_SENTENCE}`);
    expectNoRawKeys(installedSummary);
  });

  it.each([["zh-CN"], ["en-US"]] as const)("renders an unknown identifier kind as component.other and not the raw token or key in %s", (lang) => {
    const t = createT(lang);
    const other = t("settings.plugins.component.other");
    expect(other).not.toBe("settings.plugins.component.other");
    expect(other.length).toBeGreaterThan(0);
    const unknownKinds = ["futureWidget", "constructor", "toString", "hasOwnProperty"];
    for (const kind of unknownKinds) {
      expect(pluginComponentLabel(kind, t)).toBe(other);
      expect(pluginComponentLabel(kind, t)).not.toBe(kind);
    }
    render(<PluginPreviewSummary preview={{
      ...basePreview,
      unsupported: unknownKinds,
      loadable: unknownKinds.map((kind) => ({ kind, file: "" })) as LoadableComponent[],
      skipped: unknownKinds.map((kind) => ({ kind, file: undefined, reason: "invalid-config" as const })),
    }} t={t} />);
    const summary = screen.getByTestId("plugin-preview-summary");
    expectNoRawKeys(summary);
    // 三处（unsupported 一次 + loadable 与 skipped 标签）都不含原始标识符文本节点。
    const walker = document.createTreeWalker(summary, NodeFilter.SHOW_TEXT);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      const text = node.textContent?.trim() ?? "";
      expect(unknownKinds).not.toContain(text);
    }
    const labels = [...summary.querySelectorAll("li span")].map((span) => span.textContent);
    expect(labels.filter((label) => label === other)).toHaveLength(unknownKinds.length * 2);
  });
});

// —— 从 catalog src 结构化枚举实际可发出的 kind 与 unsupported 形态 ——
const catalogSrcDir = path.resolve(process.cwd(), "packages/harness-plugin-catalog/src");
const catalogSourceFiles = readdirSync(catalogSrcDir).filter((file) => file.endsWith(".ts")).map((file) => ({
  name: file,
  text: readFileSync(path.join(catalogSrcDir, file), "utf8"),
}));
const sourceOf = (name: string): string => catalogSourceFiles.find((file) => file.name === name)!.text;

function extractCatalogEmissions() {
  const protocol = sourceOf("protocol.ts");
  const metadata = sourceOf("metadata.ts");
  const manager = sourceOf("manager.ts");
  // LoadableComponent["kind"] 联合类型
  const loadableUnion = /export interface LoadableComponent\s*\{[\s\S]*?kind:\s*([^;]+);/.exec(protocol)?.[1] ?? "";
  const loadableKinds = [...loadableUnion.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  // metadata.ts 顶层循环 kind（componentIssue 的复数来源）
  const loopKinds = JSON.parse(/for \(const kind of (\[[^\]]+\]) as const\)/.exec(metadata)?.[1] ?? "[]") as string[];
  // inspectAggregate 与 componentIssue 直接给出的 kind 字面量
  const aggregateKinds = [...metadata.matchAll(/inspectAggregate(?:<[^>]*>)?\(\s*"([^"]+)"/g)].map((match) => match[1]);
  const directIssueKinds = [...metadata.matchAll(/componentIssue\("([^"]+)"/g)].map((match) => match[1]);
  const skippedKinds = [...new Set([
    ...loadableKinds.filter((kind) => kind === "skill" || kind === "command"),
    ...loopKinds, ...aggregateKinds, ...directIssueKinds,
  ])];
  // unsupported：字面量 push + apps/outputStyles 键表 + 带前缀的 `<kind>: <detail>` 形态
  const literalUnsupported = [...metadata.matchAll(/unsupported\.push\("([^"]+)"\)/g)].map((match) => match[1]);
  const keyTable = /\[\["([^"]+)",\s*"[^"]*"\],\s*\["([^"]+)",\s*"[^"]*"\]\]/.exec(metadata);
  const tableUnsupported = keyTable ? [keyTable[1]!, keyTable[2]!] : [];
  const prefixedKinds = [...new Set([
    ...loopKinds.filter((kind) => kind === "agents"),
    ...aggregateKinds,
  ])];
  // manager.ts 的 Invalid installation: 前缀 + metadata.ts 的 No valid plugin manifest… 句
  const managerPrefix = /unsupported:\s*\[`([^`$]+)\$\{/.exec(manager)?.[1] ?? "";
  const innerSentence = /throw new Error\("(No valid plugin manifest[^"]+)"\)/.exec(metadata)?.[1] ?? "";
  const brokenSentence = `${managerPrefix}${innerSentence}`;
  return { loadableKinds, skippedKinds, literalUnsupported, tableUnsupported, prefixedKinds, brokenSentence };
}

const emissions = extractCatalogEmissions();
const identifierUnsupported = [...new Set([...emissions.literalUnsupported, ...emissions.tableUnsupported])];
const allIdentifierKinds = [...new Set([...emissions.loadableKinds, ...emissions.skippedKinds, ...identifierUnsupported])];

const expectedKeyForKind = (kind: string): string => {
  if (kind === "skill" || kind === "skills") return "settings.plugins.readySkill";
  if (kind === "command" || kind === "commands") return "settings.plugins.readyCommand";
  if (kind === "runtime") return "settings.plugins.readyRuntime";
  return `settings.plugins.component.${kind}`;
};

describe("QA Y-1 structural enumeration of catalog kinds and unsupported values", () => {
  it("extracts a non-empty, cross-checked emission set from packages/harness-plugin-catalog/src", () => {
    // 防止正则失配导致空集假通过：与 protocol.ts 的联合规模及关键宿主句互相核对。
    expect(emissions.loadableKinds.length).toBeGreaterThanOrEqual(7);
    expect(emissions.loadableKinds).toContain("skill");
    expect(emissions.loadableKinds).toContain("mcpServers");
    expect(emissions.skippedKinds).toEqual(expect.arrayContaining(["skill", "command", "skills", "commands", "agents", "mcpServers", "hooks", "lspServers", "runtime"]));
    expect(identifierUnsupported).toEqual(expect.arrayContaining(["dependencies", "buildRequired", "apps", "outputStyles"]));
    expect(emissions.brokenSentence).toBe(BROKEN_SENTENCE);
  });

  it.each(["zhCN", "enUS"] as const)("has a non-key dictionary entry for every emitted identifier kind in %s", (locale) => {
    const dict = locale === "zhCN" ? zhCN : enUS;
    const mirror = locale === "zhCN" ? pluginCatalogZh : pluginCatalogEn;
    for (const kind of allIdentifierKinds) {
      const key = expectedKeyForKind(kind);
      expect(Object.hasOwn(dict, key), `${locale} missing ${key} (for kind ${kind})`).toBe(true);
      expect(Object.hasOwn(mirror, key), `pluginCatalog dictionary missing ${key}`).toBe(true);
      const value = dict[key]!;
      expect(value, `${key} value equals its key`).not.toBe(key);
      expect(value).not.toMatch(KEY_PATTERN);
      expect(value, `${key} value equals raw kind ${kind}`).not.toBe(kind);
    }
  });

  it.each([["zh-CN"], ["en-US"]] as const)("renders non-key, non-raw text for every emitted value across unsupported/loadable/skipped in %s", (lang) => {
    const t = createT(lang);
    const prefixedUnsupported = emissions.prefixedKinds.map((kind) => `${kind}: broken entry detail with path/file.json`);
    const preview = {
      ...basePreview,
      unsupported: [...identifierUnsupported, ...prefixedUnsupported, emissions.brokenSentence],
      loadable: emissions.loadableKinds.map((kind) => ({ kind: kind as LoadableComponent["kind"], file: "" })),
      skipped: emissions.skippedKinds.map((kind) => ({ kind, file: undefined, reason: "invalid-config" as const })),
    };
    render(<PluginPreviewSummary preview={preview} t={t} />);
    const summary = screen.getByTestId("plugin-preview-summary");
    expectNoRawKeys(summary);
    // 损坏安装句按原文显示。
    expect(summary.textContent).toContain(emissions.brokenSentence);
    // 标识符 unsupported：显示本地化标签，不显示原始标识符文本节点。
    const unsupportedParagraph = [...summary.querySelectorAll("p")].find((node) => node.textContent?.startsWith(t("settings.plugins.unsupported")))!;
    expect(unsupportedParagraph).toBeTruthy();
    const renderedUnsupported = unsupportedParagraph.textContent ?? "";
    for (const kind of identifierUnsupported) {
      const expectedLabel = t(expectedKeyForKind(kind));
      expect(renderedUnsupported).toContain(expectedLabel);
    }
    // 带冒号的 issue 详情：映射为类别标签，详情原文不外泄为标签。
    for (const kind of emissions.prefixedKinds) {
      const expectedLabel = t(expectedKeyForKind(kind));
      expect(renderedUnsupported).toContain(expectedLabel);
    }
    expect(renderedUnsupported).not.toContain("broken entry detail with path/file.json");
    // loadable / skipped 行的标签：等于词典值、不等于原始 kind 或键名。
    const labels = [...summary.querySelectorAll("li span")].map((node) => node.textContent);
    const expectedRowLabels = [
      ...emissions.loadableKinds.map((kind) => t(expectedKeyForKind(kind))),
      ...emissions.skippedKinds.map((kind) => t(expectedKeyForKind(kind))),
    ];
    expect(labels).toEqual(expectedRowLabels);
    for (const kind of [...emissions.loadableKinds, ...emissions.skippedKinds]) {
      expect(labels).not.toContain(kind);
    }
  });
});

describe("QA Y-1 UninstallDialog reachability of broken-install text", () => {
  it("never renders plugin.unsupported (including broken-install sentences or raw keys) and renders only loadable items", () => {
    const source = readFileSync(path.resolve(process.cwd(), "src/webview/src/components/settings/plugins/UninstallDialog.tsx"), "utf8");
    expect(source).not.toContain("plugin.unsupported");
    expect(source).not.toContain("plugin.skipped");

    for (const lang of ["zh-CN", "en-US"] as const) {
      const t = createT(lang);
      const plugin: InstalledPlugin = {
        ...basePreview,
        installedAt: "2027-01-01",
        unsupported: [BROKEN_SENTENCE, "dependencies", "futureWidget"],
        loadable: [
          { kind: "skill", file: "skills/ok/SKILL.md", invocation: "/ok" },
          { kind: "mcpServers", file: "" },
        ],
        skipped: [{ kind: "skill", file: "skills/bad/SKILL.md", reason: "invalid-config" }],
      };
      const { unmount } = render(<UninstallDialog plugin={plugin} t={t} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />);
      const dialog = screen.getByTestId("plugin-uninstall-dialog");
      expect(dialog.textContent).not.toContain("Invalid installation");
      expect(dialog.textContent).not.toContain("No valid plugin manifest");
      expect(dialog.textContent).not.toContain("dependencies");
      expect(dialog.textContent).not.toContain("futureWidget");
      expect(dialog.textContent).not.toContain("skills/bad/SKILL.md");
      expectNoRawKeys(dialog);
      expect(dialog.querySelectorAll("li")).toHaveLength(2);
      expect(dialog.textContent).toContain("/ok");
      expect(dialog.textContent).toContain(t("settings.plugins.component.mcpServers"));
      unmount();
    }
  });

  it("when a broken installation has empty loadable, UninstallDialog lists zero component rows and still no raw key", () => {
    const t = createT("zh-CN");
    const { token: _token, replacing: _replacing, ...rest } = basePreview;
    const broken: InstalledPlugin = {
      ...rest, installedAt: "2027-01-01", loadable: [], installable: false, blocked: "no-components",
      unsupported: [BROKEN_SENTENCE], components: [],
    };
    render(<UninstallDialog plugin={broken} t={t} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    const dialog = screen.getByTestId("plugin-uninstall-dialog");
    expect(dialog.querySelectorAll("li")).toHaveLength(0);
    expect(dialog.textContent).toBeTruthy();
    expect(dialog.textContent).not.toContain("Invalid installation");
    expectNoRawKeys(dialog);
  });

  it.each([["zh-CN"], ["en-US"]] as const)("renders invocation in <code>, path in <code>, and file-less label in a non-mono <span> with no <code> in %s", (lang) => {
    const t = createT(lang);
    const source = readFileSync(path.resolve(process.cwd(), "src/webview/src/components/settings/plugins/UninstallDialog.tsx"), "utf8");
    expect(source).not.toContain("plugin.unsupported");
    expect(source).not.toContain("plugin.skipped");

    const plugin: InstalledPlugin = {
      ...basePreview,
      installedAt: "2027-01-01",
      loadable: [
        { kind: "skill", file: "skills/ok/SKILL.md", invocation: "/ok" },
        { kind: "command", file: "commands/deploy.md" },
        { kind: "mcpServers", file: "" },
        { kind: "hooks", file: "" },
      ],
    };
    render(<UninstallDialog plugin={plugin} t={t} busy={false} onCancel={vi.fn()} onConfirm={vi.fn()} />);
    const dialog = screen.getByTestId("plugin-uninstall-dialog");
    const rows = [...dialog.querySelectorAll("ul > li")];
    expect(rows).toHaveLength(4);

    // 形状 1：invocation 非空 → <code> 显示 invocation（优先于 file）。
    expect(rows[0]!.querySelectorAll("code")).toHaveLength(1);
    expect(rows[0]!.querySelector("code")!.textContent).toBe("/ok");
    expect(rows[0]!.querySelector("code")!.classList.contains("font-mono")).toBe(true);
    expect(rows[0]!.querySelectorAll("span")).toHaveLength(0);

    // 形状 2：仅路径 → <code> 显示路径。
    expect(rows[1]!.querySelectorAll("code")).toHaveLength(1);
    expect(rows[1]!.querySelector("code")!.textContent).toBe("commands/deploy.md");
    expect(rows[1]!.querySelector("code")!.classList.contains("font-mono")).toBe(true);
    expect(rows[1]!.querySelectorAll("span")).toHaveLength(0);

    // 形状 3：file-less → 无 <code>，非 mono 的普通 <span> 显示本地化类别标签。
    const expectedLabels = [t("settings.plugins.component.mcpServers"), t("settings.plugins.component.hooks")];
    for (const [offset, row] of [rows[2]!, rows[3]!].entries()) {
      expect(row.querySelectorAll("code")).toHaveLength(0);
      const spans = row.querySelectorAll("span");
      expect(spans).toHaveLength(1);
      const labelSpan = spans[0]!;
      expect(labelSpan.textContent).toBe(expectedLabels[offset]);
      expect(labelSpan.classList.contains("font-mono")).toBe(false);
      expect(labelSpan.className).not.toMatch(/mono/);
      // 除图标 <svg> 外，行内可见子元素只有这一个标签 <span>。
      const nonSvgChildren = [...row.children].filter((el) => el.tagName.toLowerCase() !== "svg");
      expect(nonSvgChildren).toEqual([labelSpan]);
      expect(labelSpan.textContent).not.toMatch(KEY_PATTERN);
    }
    expectNoRawKeys(dialog);
  });
});

// ml-auto 右对齐裁定收口：文件行与无文件行的标签共享右边缘（区别于开发者
// 仅断言 classList 包含 ml-auto 的钉——这里同时断言 <code> 不带 ml-auto、
// 无文件行的标签是 flex 行唯一非图标子节点、无其他文本子元素）。
describe("QA preview summary right-edge label alignment contract", () => {
  it.each([["zh-CN"], ["en-US"]] as const)("keeps both file-backed and file-less labels on ml-auto while no <code> carries ml-auto in %s", (lang) => {
    const t = createT(lang);
    render(<PluginPreviewSummary preview={{
      ...basePreview,
      unsupported: [],
      loadable: [
        { kind: "skill", file: "skills/ok/SKILL.md", invocation: "/ok" },
        { kind: "mcpServers", file: "" },
      ],
      skipped: [{ kind: "hooks", file: undefined, reason: "invalid-config" }],
    }} t={t} />);
    const summary = screen.getByTestId("plugin-preview-summary");
    const rows = [...summary.querySelectorAll("li")];
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      const spans = row.querySelectorAll("span");
      expect(spans).toHaveLength(1);
      expect(spans[0]!.classList.contains("ml-auto")).toBe(true);
      expect(spans[0]!.classList.contains("font-mono")).toBe(false);
    }
    // 文件行 <code> 不携带 ml-auto（不能把 auto 外边距加在路径上）。
    const code = rows[0]!.querySelector("code")!;
    expect(code.textContent).toBe("skills/ok/SKILL.md");
    expect(code.classList.contains("ml-auto")).toBe(false);
    // 无文件行零 <code>，flex 容器里标签是唯一的元素子节点。
    for (const row of [rows[1]!, rows[2]!]) {
      expect(row.querySelectorAll("code")).toHaveLength(0);
      const flexRow = row.querySelector("div.flex")!;
      expect(flexRow).toBeTruthy();
      expect([...flexRow.children]).toEqual([row.querySelector("span")!]);
    }
    expect(rows[1]!.querySelector("span")!.textContent).toBe(t("settings.plugins.component.mcpServers"));
    expect(rows[2]!.querySelector("span")!.textContent).toBe(t("settings.plugins.component.hooks"));
  });
});
