import fs from "node:fs/promises";
import path from "node:path";
import { classifySkillTools, isSkillInvocable, resolveSkillPriority, validateSkillFile, type ResolvedSkillRow, type SkillLayerEntry, type ToolEnvironmentFacts } from "@innocenceharness/harness-skills";
import { scanSkillDiagnostics, type SkillScanRoot } from "@innocenceharness/plugin-skills";
import { bundleManifest, componentFiles } from "@innocenceharness/harness-plugin-catalog";
import type { SkillEnvironmentSnapshot } from "@innocenceharness/harness-plugin-catalog";
import { builtinSkills } from "@innocenceharness/plugin-builtin-skills";
import { computerControlSkill } from "@innocenceharness/tools-computer/skill";
import type { HarnessSettings } from "@innocenceharness/harness-electron";
import type { PluginInventory } from "../shared/ipc";
import type { SkillValidationReport } from "../shared/skillSettingsIpc";
import { sanitizeDiagnosticText } from "./diagnosticSanitizer";
import { declaredMcpServices } from "./skillValidationEnvironment";

/** 插件清单顺序中的内置工具面；只按激活事实补全，不连接服务、不探测命令。 */
const TOOL_OWNERS: Readonly<Record<string, readonly string[]>> = {
  fs: ["Read", "Write", "Edit", "Glob", "Grep"], shell: ["Bash"], subagent: ["Task"],
  todo: ["TodoWrite"], web: ["web_fetch"], reference: ["read_reference"],
  archive: ["make_archive"], ssh: ["remote_shell"], ask: ["ask_user"],
  team: ["send_message"], planflow: ["plan_submit"], memory: ["memory_write", "memory_list", "memory_read"],
  computer: ["computer_screenshot", "computer_click", "computer_type", "computer_key", "computer_scroll"],
};
const BUILTIN_LAYER_IDS = new Set(["builtin-skills", "computer"]);

export interface SkillValidationHostInput {
  workspaceRoot: string;
  /** 应用数据根（appDataRoot()）；用户技能与命令分别位于其 skills / commands 子目录。 */
  userDataRoot: string;
  builtinRoot: string;
  pluginRoot: string;
  settings: HarnessSettings;
  platform?: NodeJS.Platform;
  inventory?: PluginInventory | (() => Promise<PluginInventory>);
  /** 已读取的顶层与 bundle 服务声明；空数组仅表示没有声明。 */
  declaredServices?: readonly string[];
  /** 可注入磁盘根以便隔离测试；生产调用使用四根默认值。 */
  scanRoots?: readonly SkillScanRoot[];
  /** 宿主日志只记录安全分类，不接收原始异常。 */
  onUnavailable?(reason: string): void;
}

export interface SkillValidationHostPorts {
  workspaceRoot(): string;
  /** 惰性读取应用数据根；目录与 MCP 声明都从同一根派生。 */
  userDataRoot(): string;
  builtinRoot(): string;
  pluginRoot(): string;
  settings(): HarnessSettings;
  inventory(): Promise<PluginInventory>;
  /** 一次扫描派生的完整环境与逐插件排除视图，供目录快照复用。 */
  environmentSkillSnapshot?(): Promise<SkillEnvironmentSnapshot>;
  onUnavailable?(reason: string): void;
}

function relativeDisplay(file: string): string {
  const normalized = file.replaceAll("\\", "/").replace(/^\.\//, "");
  return normalized.split("/").some((part) => part === "..") ? path.posix.basename(normalized) : normalized;
}

function sanitizeEntry(entry: SkillLayerEntry): SkillLayerEntry {
  return {
    ...entry,
    name: sanitizeDiagnosticText(entry.name), description: sanitizeDiagnosticText(entry.description),
    file: relativeDisplay(entry.file),
    compatibility: entry.compatibility === undefined ? undefined : sanitizeDiagnosticText(entry.compatibility),
    allowedTools: entry.allowedTools?.map((tool) => ({ ...tool, name: sanitizeDiagnosticText(tool.name) })),
  };
}

function scanRoots(input: SkillValidationHostInput): readonly SkillScanRoot[] {
  if (input.scanRoots) return input.scanRoots;
  const roots: SkillScanRoot[] = [
    { dir: path.join(input.workspaceRoot, ".innocence", "skills"), source: "project" },
    { dir: path.join(input.userDataRoot, "skills"), source: "user" },
    { dir: path.join(input.workspaceRoot, ".innocence", "commands"), source: "command", key: "project-command" },
    { dir: path.join(input.userDataRoot, "commands"), source: "command", key: "user-command" },
  ];
  return input.workspaceRoot.trim() ? roots : roots.filter((entry) => entry.source === "user" || entry.key === "user-command");
}

async function diskLayers(input: SkillValidationHostInput, environment?: ToolEnvironmentFacts): Promise<SkillLayerEntry[][]> {
  return scanSkillDiagnostics(scanRoots(input), environment);
}

/** bundle 按实际组件路径投影；无文件头的 command 与生态适配器一样降级为文件名技能。 */
async function bundleLayer(root: string, entry: PluginInventory[number], active: boolean, input: SkillValidationHostInput, environment?: ToolEnvironmentFacts): Promise<SkillLayerEntry[] | undefined> {
  try {
    const manifest = await bundleManifest(root);
    if (!manifest) return undefined;
    const layer: SkillLayerEntry[] = [];
    for (const kind of ["skills", "commands"] as const) {
      const files = await componentFiles(root, kind, manifest, (reason) => input.onUnavailable?.(reason));
      for (const file of files) {
        const raw = await fs.readFile(path.join(root, file), "utf8").catch(() => null);
        const displayFile = relativeDisplay(file);
        const directory = kind === "skills";
        const degraded = kind === "commands" && raw !== null && !raw.startsWith("---");
        const { facts, diagnostics, loadable } = validateSkillFile({ raw, entryName: directory ? path.posix.basename(path.posix.dirname(displayFile)) : path.basename(displayFile, ".md"), kind: directory ? "directory" : "command" });
        const name = degraded ? path.basename(displayFile, path.extname(displayFile)) : facts.name ?? path.basename(displayFile, ".md");
        layer.push({
          id: `plugin:${entry.id}:${displayFile}`, name,
          description: degraded ? raw.split(/\r?\n/, 1)[0]!.trim().slice(0, 80) || entry.id : facts.description ?? "",
          source: "plugin", pluginId: entry.id, file: displayFile, enabled: active,
          loadable: degraded || loadable, diagnostics: !degraded ? diagnostics : isSkillInvocable(name) ? [] : [{ code: "invocation-unmatchable", field: "name", severity: "advice" }],
          ...(facts.compatibility !== undefined ? { compatibility: facts.compatibility } : {}),
          ...(facts.allowedTools !== undefined ? { allowedTools: classifySkillTools(facts.allowedTools, environment ?? { knownTools: [], declaredServices: [] }) } : {}),
        });
      }
    }
    return layer;
  } catch {
    input.onUnavailable?.("plugin-scan-unavailable");
    return [];
  }
}

async function pluginLayers(input: SkillValidationHostInput, inventory: PluginInventory, environment?: ToolEnvironmentFacts): Promise<SkillLayerEntry[][]> {
  const layers: SkillLayerEntry[][] = [];
  for (const entry of inventory) {
    if (BUILTIN_LAYER_IDS.has(entry.id)) continue;
    let layer: SkillLayerEntry[] = [];
    for (const root of [path.join(input.pluginRoot, entry.id), path.join(input.builtinRoot, entry.id)]) {
      const scanned = await bundleLayer(root, entry, entry.state === "active", input, environment);
      if (scanned) { layer = scanned; break; }
    }
    layers.push(layer);
  }
  return layers;
}

function builtinLayer(input: SkillValidationHostInput, inventory: PluginInventory): SkillLayerEntry[] {
  const builtinState = inventory.find((entry) => entry.id === "builtin-skills")?.state;
  const enabled = builtinState === undefined || builtinState === "active";
  const rows: SkillLayerEntry[] = builtinSkills.map((skill) => ({
    id: `builtin:${skill.name}`, name: skill.name, description: skill.description,
    source: "builtin", file: skill.name, enabled, loadable: true, diagnostics: [],
  }));
  const computerActive = inventory.some((entry) => entry.id === "computer" && entry.state === "active");
  if ((input.platform ?? process.platform) === "win32" && computerActive && input.settings.computerEnabled !== false && input.settings.pluginToggles?.computer !== false) {
    rows.unshift({
      id: `builtin:${computerControlSkill.name}`, name: computerControlSkill.name, description: computerControlSkill.description,
      source: "builtin", file: computerControlSkill.name, enabled: true, loadable: true, diagnostics: [],
    });
  }
  return rows;
}

function toolEnvironment(input: SkillValidationHostInput, inventory: PluginInventory, declaredServices: readonly string[]): ToolEnvironmentFacts {
  const active = new Set(inventory.filter((entry) => entry.state === "active").map((entry) => entry.id));
  if ((input.platform ?? process.platform) !== "win32" || input.settings.pluginToggles?.computer === false || input.settings.computerEnabled === false) active.delete("computer");
  if (input.settings.pluginToggles?.memory === false) active.delete("memory");
  const knownTools = Object.entries(TOOL_OWNERS).filter(([id]) => active.has(id)).flatMap(([, tools]) => tools);
  return { knownTools, declaredServices };
}

async function inventoryOf(input: SkillValidationHostInput): Promise<PluginInventory> {
  return typeof input.inventory === "function" ? await input.inventory() : input.inventory ?? [];
}

async function resolvedLayers(input: SkillValidationHostInput, inventory: PluginInventory, environment?: ToolEnvironmentFacts): Promise<SkillLayerEntry[][]> {
  const disk = await diskLayers(input, environment);
  const skills = inventory.find((entry) => entry.id === "skills");
  const disabled = skills ? skills.state !== "active" : input.settings.pluginToggles?.skills === false;
  // 清单中的磁盘、内置技能先于额外的用户插件注册。停用后保留诊断，不能占用调用名。
  const visible = disabled ? disk.map((layer) => layer.map((row) => ({ ...row, enabled: false, managedId: undefined }))) : disk;
  return [...visible, builtinLayer(input, inventory), ...await pluginLayers(input, inventory, environment)];
}

export interface SkillValidationCollection {
  report: SkillValidationReport;
  environmentSkillNames: string[];
  /** 从已扫描层派生排除指定插件后的赢家；不重复读取磁盘或清单。 */
  names(pluginId?: string): string[];
}

function namesFromLayers(layers: readonly SkillLayerEntry[][], pluginId?: string): string[] {
  const visible = pluginId === undefined ? layers : layers.map((layer) => layer.filter((entry) => entry.pluginId !== pluginId));
  return resolveSkillPriority(visible).filter((row) => row.state === "active").map((row) => row.name);
}

/** 一次收集同时派生报表与环境名；排除插件只过滤已收集的层，不重新扫描。 */
export async function collectSkillValidation(input: SkillValidationHostInput): Promise<SkillValidationCollection> {
  let inventory: PluginInventory = [];
  let environment: ToolEnvironmentFacts | undefined;
  try {
    inventory = await inventoryOf(input);
    const declaredServices = input.declaredServices ?? await declaredMcpServices(input, inventory);
    environment = toolEnvironment(input, inventory, declaredServices);
  } catch { input.onUnavailable?.("inventory-unavailable"); }
  const layers = await resolvedLayers(input, inventory, environment);
  const rows: ResolvedSkillRow[] = resolveSkillPriority(layers.map((layer) => layer.map((entry) => sanitizeEntry(entry))));
  const environmentSkillNames = rows.filter((row) => row.state === "active").map((row) => row.name);
  return { report: { rows }, environmentSkillNames, names: (pluginId) => namesFromLayers(layers, pluginId) };
}

/** 面板与预览碰撞检查共用的当前环境赢家；只含 enabled + loadable 的 active 行。 */
export async function environmentSkillNames(input: SkillValidationHostInput, pluginId?: string): Promise<string[]> {
  return (await collectSkillValidation(input)).names(pluginId);
}

/** 报表按注册序解析，再统一脱敏；插件层失败只留下空层，磁盘扫描继续。 */
export async function buildSkillValidationReport(input: SkillValidationHostInput): Promise<SkillValidationReport> {
  return (await collectSkillValidation(input)).report;
}

/** 生产宿主与预览碰撞检查共用同一组根、清单和声明来源。 */
export function createSkillValidationHost(ports: SkillValidationHostPorts) {
  const input = (): SkillValidationHostInput => ({
    workspaceRoot: ports.workspaceRoot(), userDataRoot: ports.userDataRoot(), builtinRoot: ports.builtinRoot(), pluginRoot: ports.pluginRoot(),
    settings: ports.settings(), inventory: ports.inventory, onUnavailable: ports.onUnavailable,
  });
  const environmentSnapshot = async (): Promise<SkillEnvironmentSnapshot> => {
    const collected = await collectSkillValidation(input());
    const byPlugin: Record<string, readonly string[]> = {};
    for (const layer of collected.report.rows) {
      const pluginId = layer.pluginId;
      if (pluginId !== undefined && byPlugin[pluginId] === undefined) byPlugin[pluginId] = collected.names(pluginId);
    }
    return { all: collected.environmentSkillNames, byPlugin };
  };
  return {
    collect: async () => collectSkillValidation(input()),
    report: async () => buildSkillValidationReport(input()),
    names: async (pluginId?: string) => environmentSkillNames(input(), pluginId),
    environmentSnapshot,
  };
}
