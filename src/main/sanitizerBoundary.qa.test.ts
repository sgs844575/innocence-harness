// QA 独立验证（G-17 · 第三轮）：F-13 / F-14 脱敏器在宿主边界的集成钉
// （不单测 sanitizeDiagnosticText——此前单测全绿而宿主 DTO / 行 / 日志仍出错）。
// 三个真实宿主出口，全部由假包 / 假目录供应文本：
//  1) pluginCatalogService 的 DTO：已安装与预览行的 title / description / unsupported；
//  2) skillValidationHost 的行：磁盘技能行与 bundle 插件行的
//     name / description / compatibility / allowedTools[].name（经真实 frontmatter 解析）；
//  3) 宿主日志行：pluginCatalogService 未知错误分支 logger.error 的完整日志文本。
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogService, InstalledPlugin, InstallPreview } from "@innocenceharness/harness-plugin-catalog";
import type { HarnessSettings } from "@innocenceharness/harness-electron";
import { PluginCatalogErrorReasons } from "../shared/pluginCatalogIpc";
import type { SkillValidationRow } from "../shared/skillSettingsIpc";
import { createPluginSettingsService } from "./pluginCatalogService";
import { buildSkillValidationReport } from "./skillValidationHost";

const log = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("./logger", () => ({ logger: { error: log.error, warn: vi.fn(), info: vi.fn() } }));

type Expectation = "keep" | "redact";
interface Case { label: string; input: string; mode: Expectation; forbidden: string[] }

const BS = "\\";

// KEEP：普通元数据散文、版本、相对路径、URL、工具名必须逐字保留。
const keepCases: Case[] = [
  { label: "compat node", input: "Node 22 required", mode: "keep", forbidden: [] },
  { label: "compat bash", input: "Requires bash 4 or newer", mode: "keep", forbidden: [] },
  { label: "compat go check quoted", input: 'Requires Go 1.21 or newer (check with "go version")', mode: "keep", forbidden: [] },
  { label: "make sure node quoted", input: 'Make sure "node" is on PATH', mode: "keep", forbidden: [] },
  { label: "run node with package.json", input: "Run node with package.json present", mode: "keep", forbidden: [] },
  { label: "review hyphen prose", input: "Code review helper - checks style", mode: "keep", forbidden: [] },
  { label: "version dry-run flag", input: "v1.2.3 --dry-run", mode: "keep", forbidden: [] },
  { label: "relative skill path", input: "skills/review/SKILL.md", mode: "keep", forbidden: [] },
  { label: "https url", input: "https://host/a/b", mode: "keep", forbidden: [] },
  { label: "mcp tool token", input: "mcp__docs__lookup", mode: "keep", forbidden: [] },
  { label: "tool slash grammar", input: "docs / lookup", mode: "keep", forbidden: [] },
];

// REDACT：只断言契约规定的必须消失片段（forbidden），不锁死占位符的具体排版。
const redactCases: Case[] = [
  { label: "sshpass password", input: "sshpass -p hunter2 ssh host", mode: "redact", forbidden: ["hunter2", "-p"] },
  { label: "mysql attached password", input: "mysql -u root -phunter2", mode: "redact", forbidden: ["hunter2", "-phunter2"] },
  { label: "env prefix assignment", input: "TOKEN_X=abc node x.js", mode: "redact", forbidden: ["abc", "TOKEN_X="] },
  { label: "python3 venv module", input: "python3 -m venv .venv", mode: "redact", forbidden: ["-m", ".venv"] },
  { label: "pwsh command string", input: 'pwsh -Command "Get-Content secret.txt"', mode: "redact", forbidden: ["secret.txt"] },
  { label: "relative script flag", input: "./scripts/x.sh --flag", mode: "redact", forbidden: ["--flag"] },
  { label: "node script api key", input: "node script.js --api-key=abc", mode: "redact", forbidden: ["abc", "script.js", "--api-key"] },
  { label: "npm run token", input: "npm run build --token=abc", mode: "redact", forbidden: ["abc", "--token"] },
  { label: "git config extraheader", input: "git -c http.extraheader=AUTH x", mode: "redact", forbidden: ["AUTH", "http.extraheader"] },
  { label: "curl bearer header cue", input: 'command: curl -H "Authorization: Bearer x" https://h/x', mode: "redact", forbidden: ["Bearer x", "Bearer", "Authorization", "https://h/x"] },
  { label: "sh -c inline script", input: "sh -c 'print secret'", mode: "redact", forbidden: ["secret", "print secret"] },
  {
    label: "windows drive absolute path", mode: "redact",
    input: `EPERM: open 'C:${BS}Users${BS}alice${BS}.innocence${BS}skills${BS}review${BS}SKILL.md'`,
    forbidden: [`C:${BS}`, "Users", "alice", ".innocence", BS],
  },
  {
    label: "windows UNC absolute path", mode: "redact",
    input: String.raw`open '\\fileserver\share\alice\secret-plugin\SKILL.md'`,
    forbidden: ["fileserver", "share", "alice", "secret-plugin", String.raw`\\`],
  },
  {
    label: "posix absolute path", mode: "redact",
    input: "ENOENT: open '/home/alice/.innocence/skills/review/SKILL.md'",
    forbidden: ["/home", "alice", ".innocence"],
  },
  { label: "authorization bearer token", input: "Authorization: Bearer abc.def", mode: "redact", forbidden: ["abc.def"] },
  { label: "env variable reference", input: "uses ${HOME}/bin", mode: "redact", forbidden: ["${HOME}", "HOME", "/bin"] },
];

const allCases = [...keepCases, ...redactCases];

function assertExpectation(actual: string, testCase: Case): void {
  if (testCase.mode === "keep") {
    expect(actual, `KEEP expected verbatim for input=${JSON.stringify(testCase.input)}`).toBe(testCase.input);
    return;
  }
  const leaked = testCase.forbidden.filter((fragment) => actual.includes(fragment));
  expect(leaked, `REDACT leaked ${JSON.stringify(leaked)} for input=${JSON.stringify(testCase.input)}; actual=${JSON.stringify(actual)}`).toEqual([]);
  expect(actual, `REDACT left input unchanged; actual=${JSON.stringify(actual)}`).not.toBe(testCase.input);
}

// —— 出口 1 + 3：pluginCatalogService DTO 与宿主日志行 ——
function catalogFixture(input: string, throwOnAction: boolean): { service: ReturnType<typeof createPluginSettingsService>; source: { url: string } } {
  const row = {
    id: "installed-sanitizer", name: "sanitizer-probe", title: input, description: input, version: "1.0.0",
    format: "bundle" as const, components: ["skills"], unsupported: [input], installable: false,
    source: { url: "https://git.example.org/team/sanitizer.git" }, commit: "a".repeat(40), installedAt: "2027-01-02",
    manifest: { chosen: "plugin.json", candidates: ["plugin.json"], ignored: [] }, loadable: [], skipped: [],
  } satisfies InstalledPlugin;
  const preview = { ...row, token: "tok-sanitizer", replacing: false };
  delete (preview as Partial<InstalledPlugin>).installedAt;
  const installPreview: InstallPreview = preview as InstallPreview;
  const catalog: CatalogService = {
    snapshot: vi.fn(async () => ({
      markets: [{ id: "m1", title: input, source: { url: "https://git.example.org/m.git" }, updatedAt: "2027-01-02", syncError: input, entries: [{ name: "entry", description: input, unavailable: input }] }],
      installed: [row],
    })),
    addMarket: vi.fn(async () => undefined), refreshMarket: vi.fn(async () => undefined), removeMarket: vi.fn(async () => undefined),
    preview: vi.fn(async () => { if (throwOnAction) throw new Error(input); return installPreview; }),
    install: vi.fn(async () => { if (throwOnAction) throw new Error(input); }),
    discard: vi.fn(async () => { throw new Error(input); }),
    uninstall: vi.fn(async () => { throw new Error(input); }),
    dispose: vi.fn(async () => undefined),
  };
  const service = createPluginSettingsService({
    catalog, inventory: async () => [], setEnabled: async () => undefined, changed: vi.fn(),
  });
  return { service, source: { url: "https://git.example.org/team/sanitizer.git" } };
}

// —— 出口 2：skillValidationHost 行（磁盘 + bundle 插件行） ——
let tempRoot = "";
beforeEach(async () => {
  log.error.mockClear();
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "qa-sanitizer-boundary-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(tempRoot, { recursive: true, force: true });
});

const yamlLine = (value: string): string => JSON.stringify(value);

async function hostRows(input: string) {
  const projectSkills = path.join(tempRoot, "workspace", ".innocence", "skills");
  const skillDir = path.join(projectSkills, "fixture-skill");
  await fs.mkdir(skillDir, { recursive: true });
  // 用 JSON.stringify 生成合法 YAML 双引号标量（正确转义换行、引号、反斜杠），经真实 YAML 解析器往返。
  const frontmatter = [
    "---",
    `name: ${yamlLine(input)}`,
    `description: ${yamlLine(input)}`,
    `compatibility: ${yamlLine(input)}`,
    `allowed-tools: [${yamlLine(input)}]`,
    "---",
    "Body.",
  ].join("\n");
  await fs.writeFile(path.join(skillDir, "SKILL.md"), frontmatter, "utf8");

  // bundle 插件来源（bundleLayer 独立组装 name/description/compatibility/allowedTools）。
  const pluginDir = path.join(tempRoot, "plugins", "installed-sanitizer");
  await fs.mkdir(path.join(pluginDir, "skills", "bundle-fixture"), { recursive: true });
  await fs.writeFile(path.join(pluginDir, "plugin.json"), JSON.stringify({ name: "sanitizer-bundle", skills: "skills" }), "utf8");
  await fs.writeFile(path.join(pluginDir, "skills", "bundle-fixture", "SKILL.md"), frontmatter, "utf8");

  const report = await buildSkillValidationReport({
    workspaceRoot: path.join(tempRoot, "workspace"),
    userDataRoot: path.join(tempRoot, "user"),
    builtinRoot: path.join(tempRoot, "builtin"),
    pluginRoot: path.join(tempRoot, "plugins"),
    settings: { workspaceRoot: path.join(tempRoot, "workspace"), computerEnabled: false, pluginToggles: {} } as unknown as HarnessSettings,
    platform: "win32",
    inventory: [{ id: "installed-sanitizer", title: "Sanitizer", state: "active", core: false, client: false, toggleable: true, via: "default" }],
    declaredServices: [],
  });
  const disk = report.rows.find((row) => row.id === "project:fixture-skill/SKILL.md");
  const bundle = report.rows.find((row) => row.id === "plugin:installed-sanitizer:skills/bundle-fixture/SKILL.md");
  expect(disk, "disk skill row must exist (original input name survives YAML parse)").toBeTruthy();
  expect(bundle, "bundle skill row must exist").toBeTruthy();
  return { disk: disk!, bundle: bundle! };
}

function expectRowFields(row: SkillValidationRow, label: string, testCase: Case): void {
  expect(typeof row.name, `${label}.name`).toBe("string");
  assertExpectation(row.name as string, testCase);
  assertExpectation(row.description as string, { ...testCase, label: `${testCase.label} (${label}.description)` });
  assertExpectation(row.compatibility as string, { ...testCase, label: `${testCase.label} (${label}.compatibility)` });
  const tools = row.allowedTools as Array<{ name: string }> | undefined;
  expect(Array.isArray(tools) && tools.length === 1, `${label}.allowedTools must carry one entry; actual=${JSON.stringify(tools)}`).toBe(true);
  assertExpectation(tools![0]!.name, { ...testCase, label: `${testCase.label} (${label}.allowedTools[0].name)` });
}

describe("QA F-13/F-14 sanitizer pinned at the host boundary — catalog DTO", () => {
  it.each(allCases)("pluginCatalogService DTO (installed + preview, title/description/unsupported) for $label", async (testCase) => {
    const { service, source } = catalogFixture(testCase.input, false);
    const snapshot = await service.pluginCatalogSnapshot(true);
    const installed = snapshot.installed[0]!;
    assertExpectation(installed.title, { ...testCase, label: `${testCase.label} installed.title` });
    assertExpectation(installed.description, { ...testCase, label: `${testCase.label} installed.description` });
    expect(installed.unsupported).toHaveLength(1);
    assertExpectation(installed.unsupported[0]!, { ...testCase, label: `${testCase.label} installed.unsupported[0]` });

    const preview = await service.pluginPreview(source);
    assertExpectation(preview.title, { ...testCase, label: `${testCase.label} preview.title` });
    assertExpectation(preview.description, { ...testCase, label: `${testCase.label} preview.description` });
    assertExpectation(preview.unsupported[0]!, { ...testCase, label: `${testCase.label} preview.unsupported[0]` });
    expect(preview.token).toBe("tok-sanitizer");
  });

  it("also sanitizes market title/syncError/entry description and unavailable in the snapshot DTO", async () => {
    const input = "Requires bash 4 or newer";
    const { service } = catalogFixture(input, false);
    const snapshot = await service.pluginCatalogSnapshot(true);
    expect(snapshot.markets[0]!.title).toBe(input);
    expect(snapshot.markets[0]!.syncError).toBe(input);
    expect(snapshot.markets[0]!.entries[0]!.description).toBe(input);
    expect(snapshot.markets[0]!.entries[0]!.unavailable).toBe(input);
  });
});

describe("QA F-13/F-14 sanitizer pinned at the host boundary — skillValidationHost rows", () => {
  it.each(allCases)("skill rows (disk + plugin bundle: name/description/compatibility/allowedTools) for $label", async (testCase) => {
    const { disk, bundle } = await hostRows(testCase.input);
    expectRowFields(disk, "diskRow", testCase);
    expectRowFields(bundle, "bundleRow", testCase);
  });
});

describe("QA F-13/F-14 sanitizer pinned at the host boundary — host log line", () => {
  it.each(allCases)("host logger.error line redacts unknown catalog failure detail for $label", async (testCase) => {
    const { service } = catalogFixture(testCase.input, true);
    await expect(service.pluginPreview({ url: "https://git.example.org/team/sanitizer.git" })).rejects.toThrow(PluginCatalogErrorReasons.sourceUnavailable);
    expect(log.error).toHaveBeenCalledTimes(1);
    const logged = log.error.mock.calls[0]!.join(" ");
    expect(logged).toContain("plugin preview failed");
    if (testCase.mode === "keep") {
      // 散文原样保留（既不误判为命令也不截掉正文）。
      expect(logged, `KEEP expected in host log for input=${JSON.stringify(testCase.input)}`).toContain(testCase.input);
    } else {
      const leaked = testCase.forbidden.filter((fragment) => logged.includes(fragment));
      expect(leaked, `LOG REDACT leaked ${JSON.stringify(leaked)} for input=${JSON.stringify(testCase.input)}; log=${JSON.stringify(logged)}`).toEqual([]);
    }
  });
});

describe("QA F-13 multi-line and F-14 parenthesized path boundaries", () => {
  const multiCases = [
    { label: "lf multiline", input: "All good\nnpm run build --token=abc\nNode 22 required", keep: ["All good", "Node 22 required"], drop: ["abc", "--token", "npm run build"] },
    { label: "crlf multiline", input: "Node 22 required\r\nsshpass -p hunter2 ssh host", keep: ["Node 22 required"], drop: ["hunter2", "-p"] },
  ];
  it.each(multiCases)("DTO keeps prose lines and drops command secrets: $label", async ({ input, keep, drop }) => {
    const { service, source } = catalogFixture(input, false);
    const preview = await service.pluginPreview(source);
    const snapshot = await service.pluginCatalogSnapshot(true);
    const values = [
      snapshot.installed[0]!.title, snapshot.installed[0]!.description, snapshot.installed[0]!.unsupported[0]!,
      preview.title, preview.description, preview.unsupported[0]!,
    ];
    for (const value of values) {
      for (const text of keep) expect(value).toContain(text);
      for (const secret of drop) expect(value).not.toContain(secret);
    }
  });

  it.each(multiCases)("host logger.error line keeps prose lines and drops command secrets: $label", async ({ input, keep, drop }) => {
    const { service } = catalogFixture(input, true);
    await expect(service.pluginPreview({ url: "https://git.example.org/team/sanitizer.git" })).rejects.toThrow(PluginCatalogErrorReasons.sourceUnavailable);
    expect(log.error).toHaveBeenCalledTimes(1);
    const logged = log.error.mock.calls[0]!.join(" ");
    for (const text of keep) expect(logged).toContain(text);
    for (const secret of drop) expect(logged).not.toContain(secret);
  });

  it.each(multiCases)("skill rows keep prose lines and drop command secrets: $label", async ({ input, keep, drop }) => {
    const { disk, bundle } = await hostRows(input);
    for (const row of [disk, bundle]) {
      const fields = [row.name, row.description, row.compatibility ?? "", row.allowedTools?.[0]?.name ?? ""];
      for (const value of fields) {
        for (const text of keep) expect(value).toContain(text);
        for (const secret of drop) expect(value).not.toContain(secret);
      }
    }
  });

  const exactCases = [
    { label: "paren balanced drive path", input: `(D:${BS}mydir${BS}x)`, expected: "([redacted])" },
    { label: "paren keep opener", input: `(see C:${BS}x${BS}y.txt)`, expected: "(see [redacted])" },
  ];
  it.each(exactCases)("catalog DTO produces exact output for $label", async ({ input, expected }) => {
    const { service } = catalogFixture(input, false);
    const snapshot = await service.pluginCatalogSnapshot(true);
    const row = snapshot.installed[0]!;
    expect(row.title).toBe(expected);
    expect(row.description).toBe(expected);
    expect(row.unsupported[0]).toBe(expected);
  });

  it.each(exactCases)("skill rows produce exact output for $label", async ({ input, expected }) => {
    const { disk, bundle } = await hostRows(input);
    for (const row of [disk, bundle]) {
      expect(row.name).toBe(expected);
      expect(row.description).toBe(expected);
      expect(row.compatibility).toBe(expected);
      expect(row.allowedTools?.[0]?.name).toBe(expected);
    }
  });
});

// 行首占位符收口（2027-01-02 裁定后的三个产品变化之一）：行首 [redacted] 完整保留，
// 其后参数按强弱形态脱敏；命令动词跟在后面时保留动词，说明前缀 cd / Error: 保留。
describe("QA sanitizer placeholder-prefix exact outputs at host boundaries", () => {
  const BS_ = "\\";
  const placeholderCases = [
    { label: "posix tool token", input: "/usr/local/bin/tool --token x", expected: "[redacted] [redacted]" },
    { label: "windows tool password", input: `C:${BS_}tools${BS_}tool.exe --password x`, expected: "[redacted] [redacted]" },
    { label: "placeholder switch", input: "[redacted] --token x", expected: "[redacted] [redacted]" },
    { label: "placeholder slash arg", input: "[redacted] a/b", expected: "[redacted] [redacted]" },
    { label: "placeholder file arg", input: "[redacted] x.js", expected: "[redacted] [redacted]" },
    { label: "placeholder node script", input: "[redacted] node x.js", expected: "[redacted] node [redacted]" },
    { label: "cd placeholder token", input: "cd [redacted] --token x", expected: "cd [redacted]" },
    { label: "error prefix posix tool", input: "Error: /usr/local/bin/tool --token x", expected: "Error: [redacted] [redacted]" },
  ] as const;

  it.each(placeholderCases)("catalog DTO exact output for $label", async ({ input, expected }) => {
    const { service } = catalogFixture(input, false);
    const snapshot = await service.pluginCatalogSnapshot(true);
    const preview = await service.pluginPreview({ url: "https://git.example.org/team/sanitizer.git" });
    for (const value of [snapshot.installed[0]!.title, snapshot.installed[0]!.description, snapshot.installed[0]!.unsupported[0]!, preview.title, preview.description, preview.unsupported[0]!]) {
      expect(value).toBe(expected);
    }
  });

  it.each(placeholderCases)("skill rows exact output for $label", async ({ input, expected }) => {
    const { disk, bundle } = await hostRows(input);
    for (const row of [disk, bundle]) {
      expect(row.name).toBe(expected);
      expect(row.description).toBe(expected);
      expect(row.compatibility).toBe(expected);
      expect(row.allowedTools?.[0]?.name).toBe(expected);
    }
  });

  it.each(placeholderCases)("host logger.error line exact output for $label", async ({ input, expected }) => {
    const { service } = catalogFixture(input, true);
    await expect(service.pluginPreview({ url: "https://git.example.org/team/sanitizer.git" })).rejects.toThrow(PluginCatalogErrorReasons.sourceUnavailable);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0]!.join(" ")).toBe(`plugin preview failed: ${expected}`);
  });
});
