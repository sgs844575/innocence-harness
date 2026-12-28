import path from "node:path";
import type { UpdateInfo } from "electron-updater";
import { gt, valid } from "semver";
import { repository } from "../../package.json";
import { updateExeFor } from "./squirrel-events";

// 固定使用构建时的项目地址，渲染层和本地偏好均不能更改更新源。
const releases = repository.url.replace(/^git\+/, "").replace(/\.git$/, "") + "/releases/";
const maxManifestBytes = 4096;

function stable(version: string): boolean {
  return valid(version) === version && !version.includes("-");
}

interface InstallLayout {
  packaged: boolean;
  controlled: boolean;
  version: string;
  platform: string;
  arch: string;
  executable: string;
  isFile: (file: string) => boolean;
}

/** 旧安装保持原更新通道。向导安装同时具备卸载程序和更新配置，便携包不启动更新。 */
export function installedUpdateKind(input: InstallLayout): "legacy" | "wizard" | undefined {
  if (!input.packaged || input.controlled || input.platform !== "win32" || input.arch !== "x64"
    || !stable(input.version) || !releases.startsWith("https://")) return undefined;
  const root = path.dirname(input.executable);
  if (path.basename(root) === "app-" + input.version && input.isFile(updateExeFor(input.executable))) {
    return "legacy";
  }
  if (input.isFile(path.join(root, "Uninstall InnocenceHarness.exe"))
    && input.isFile(path.join(root, "resources", "app-update.yml"))) return "wizard";
  return undefined;
}

export function isUpdateInstall(input: InstallLayout): boolean {
  return installedUpdateKind(input) !== undefined;
}

export function releaseFeed(version: string): string {
  if (!stable(version)) throw new Error("Invalid update version");
  return new URL("download/v" + version + "/", releases).href;
}

function validDigest(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 88) return false;
  const decoded = Buffer.from(value, "base64");
  return decoded.length === 64 && decoded.toString("base64") === value;
}

/** 固定标签内只接受本版本单一完整安装包。两个清单字段必须指向相同文件和校验值。 */
export function installerFile(version: string, raw: unknown) {
  const info = raw as Partial<UpdateInfo> | null;
  const name = `InnocenceHarness-${version}-win-x64.exe`;
  const file = Array.isArray(info?.files) && info.files.length === 1 ? info.files[0] : undefined;
  if (!stable(version) || info?.version !== version || info.path !== name || !validDigest(info.sha512)
    || "packages" in info || "url" in info || "sha2" in info
    || !file || file.url !== name || file.sha512 !== info.sha512
    || typeof file.size !== "number" || !Number.isSafeInteger(file.size) || file.size <= 0
    || (file.isAdminRightsRequired !== undefined && typeof file.isAdminRightsRequired !== "boolean")
    || Object.keys(file).some((key) => !["url", "sha512", "size", "isAdminRightsRequired"].includes(key))) {
    throw new Error("Invalid installer manifest");
  }
  return { name, size: file.size, sha512: info.sha512 };
}

async function readManifest(response: Response): Promise<string> {
  if (!response.ok || !response.body || (response.url && !response.url.startsWith("https://"))) {
    throw new Error("Update manifest unavailable");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxManifestBytes) throw new Error("Update manifest too large");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

/** 发布流程每个稳定标签只发布一个完整更新包。原生检查会自动下载，因此先独立检查版本。 */
export async function latestStable(
  current: string,
  request: (url: string, init: RequestInit) => Promise<Response>,
  signal: AbortSignal,
): Promise<string | undefined> {
  const response = await request(new URL("latest/download/RELEASES", releases).href, {
    credentials: "omit", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
  });
  const manifest = await readManifest(response);
  const version = /^[0-9a-fA-F]{40} InnocenceHarness-([0-9]+\.[0-9]+\.[0-9]+)-full\.nupkg [1-9][0-9]*$/.exec(manifest)?.[1];
  if (!version || !stable(version)) throw new Error("Invalid update manifest");
  return gt(version, current) ? version : undefined;
}
