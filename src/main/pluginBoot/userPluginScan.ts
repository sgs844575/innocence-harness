// 用户根插件扫描（会话组装路径现算，不随 boot 单例缓存——新装插件下次
// 会话构建即生效）。descriptor 生成走可扩展的格式探测接口：原生格式
// （package.json [+ dist/index.js]）与标准清单布局（按 catalog 优先级
// 探测子目录或根 plugin.json，仅描述符探测——装载由宿主生态适配器在
// 组装时包裹，native 装载器不解析该布局）；更多外部格式沿
// UserPluginFormatProbe 这条缝接入。
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isPluginClientId } from "../../shared/pluginClientId";
import type { PluginDescriptor } from "../plugin-toggles-local";
import { resolveManifest, isManagedNativeInstallation } from "@innocenceharness/harness-plugin-catalog";

export const bundleProbe: UserPluginFormatProbe = {
  format: "bundle",
  matches: (entries) => entries.includes(".codex-plugin") || entries.includes(".claude-plugin") || entries.includes("plugin.json"),
  async describe(id, dir) {
    const selection = await resolveManifest(dir);
    const meta = selection?.manifest;
    const name = meta?.name;
    if (!meta || typeof name !== "string") return undefined;
    const display = typeof meta.interface === "object" && meta.interface !== null ? (meta.interface as Record<string, unknown>).displayName : undefined;
    return { id, dependencies: [], toggleable: true, title: typeof display === "string" ? display : name, format: "bundle" };
  },
};

export interface UserPluginScanResult {
  descriptors: PluginDescriptor[];
  warnings: string[];
  /** 根目录暂时不可读时，调用方可保留上一次成功取得的清单。 */
  rootUnavailable?: true;
  /** 清单仍声明客户端但构建入口暂缺。仅供开发监听使用，不准装载。 */
  pendingClients?: string[];
}

export interface UserPluginFormatProbe {
  readonly format: string;
  /** 探测目录是否属于本格式（dir 内条目清单已给出）。 */
  matches(entries: readonly string[]): boolean;
  /** 产出描述符；无法解析时返回 undefined（由调用方告警）。readJson 读取
   * 任意 JSON 文件（读失败/解析失败返回 undefined）。 */
  describe(id: string, dir: string, readJson: (file: string) => Promise<unknown>): Promise<(PluginDescriptor & { pendingClient?: true }) | undefined>;
}

function validSegment(value: string): boolean {
  // 与装载器 plain-plugin-id / 安装器谓词对齐：拒绝点前缀、路径分隔符、
  // 首尾空白（"."、".."、".hidden" 一律非法——否则会进开关空间后模块解析失败）。
  return value.length > 0 && value.trim() === value && !value.startsWith(".") && !/[\\/:]/.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function regularFile(file: string): Promise<boolean> {
  return lstat(file).then((entry) => entry.isFile(), () => false);
}

export const nativeProbe: UserPluginFormatProbe = {
  format: "native",
  matches: (entries) => entries.includes("package.json"),
  async describe(id, dir, readJson) {
    const packageFile = path.join(dir, "package.json");
    if (!await regularFile(packageFile)) return undefined;
    const pkg = await readJson(packageFile);
    if (!isRecord(pkg)) return undefined;
    const manifestFile = path.join(dir, "manifest.json");
    const manifest = await regularFile(manifestFile) ? await readJson(manifestFile) : undefined;
    const dist = path.join(dir, "dist");
    const declaresClient = isRecord(manifest) && manifest.client === true && isPluginClientId(manifest.id)
      && await lstat(dist).then((entry) => entry.isDirectory(), () => false);
    const runtime = declaresClient && await regularFile(path.join(dist, "index.js"));
    // 手动安装仍须同名。市场安装保留原始清单，但运行时与协议均只使用目录 ID。
    const eligible = declaresClient && (manifest.id === id || (runtime && await isManagedNativeInstallation(dir, pkg)));
    const client = eligible && await regularFile(path.join(dist, "client.js"));
    // 重建期间入口暂缺也不能把纯界面插件交给会话运行时。
    const clientOnly = eligible && !runtime;
    const meta = isRecord(pkg.innocenceharness) && isRecord(pkg.innocenceharness.agentMode) ? pkg.innocenceharness.agentMode : undefined;
    const title = meta && typeof meta.title === "string" && meta.title ? meta.title
      : client && typeof manifest.title === "string" && manifest.title.trim() ? manifest.title
      : typeof pkg.description === "string" && pkg.description ? pkg.description
      : id;
    const metaDescription = meta && typeof meta.description === "string" && meta.description ? meta.description : undefined;
    return {
      id,
      dependencies: [],
      toggleable: true,
      title,
      ...(client ? { client: true } : {}),
      ...(eligible && !client ? { pendingClient: true as const } : {}),
      ...(clientOnly ? { format: "client" as const } : {}),
      ...(meta ? { kind: "agent-mode" as const } : {}),
      ...(metaDescription ? { description: metaDescription } : {}),
    };
  },
};

/** 标准清单生态布局（子目录或根清单 + commands/ skills/ agents/ hooks/）。
 *  Descriptor only — loading is wrapped by the host ecosystem adapter at
 *  composition time (native loader never resolves this layout). */
export const claudeCodeProbe: UserPluginFormatProbe = {
  format: "claude-code",
  matches: (entries) => entries.includes(".claude-plugin"),
  async describe(id, dir, readJson) {
    const pkg = await readJson(path.join(dir, ".claude-plugin", "plugin.json"));
    if (!isRecord(pkg)) return undefined;
    const title = typeof pkg.description === "string" && pkg.description ? pkg.description
      : typeof pkg.name === "string" && pkg.name ? pkg.name : id;
    return { id, dependencies: [], toggleable: true, title, format: "claude-code" as const };
  },
};

export async function scanUserPlugins(
  userRoot: string,
  probes: readonly UserPluginFormatProbe[] = [nativeProbe],
): Promise<UserPluginScanResult> {
  const descriptors: PluginDescriptor[] = [];
  const pendingClients: string[] = [];
  const warnings: string[] = [];
  let dirs: string[] = [];
  try {
    dirs = (await readdir(userRoot, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { descriptors, warnings };
    return { descriptors, warnings, rootUnavailable: true };
  }
  for (const name of dirs) {
    if (!validSegment(name)) {
      warnings.push(`user plugin directory has unsafe name; skipped: ${name}`);
      continue;
    }
    const dir = path.join(userRoot, name);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      warnings.push(`user plugin directory unreadable; skipped: ${name}`);
      continue;
    }
    const probe = probes.find((p) => p.matches(entries));
    if (!probe) {
      warnings.push(`user plugin directory has no known format; skipped: ${name}`);
      continue;
    }
    const descriptor = await probe.describe(name, dir, async (file) =>
      readFile(file, "utf8").then((t) => JSON.parse(t)).catch(() => undefined),
    ).catch(() => undefined);
    if (!descriptor) {
      warnings.push(`user plugin descriptor unreadable; skipped: ${name}`);
      continue;
    }
    const { pendingClient, ...row } = descriptor;
    if (pendingClient) pendingClients.push(row.id);
    descriptors.push(row);
  }
  return { descriptors, warnings, ...(pendingClients.length ? { pendingClients } : {}) };
}
