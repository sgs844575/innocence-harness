import path from "node:path";
import { gt, valid } from "semver";
import { repository } from "../../package.json";
import { updateExeFor } from "./squirrel-events";

// 固定使用构建时的项目地址，渲染层和本地偏好均不能更改更新源。
const releases = repository.url.replace(/^git\+/, "").replace(/\.git$/, "") + "/releases/";
const maxManifestBytes = 4096;

function stable(version: string): boolean {
  return valid(version) === version && !version.includes("-");
}

export function isUpdateInstall(input: {
  packaged: boolean;
  controlled: boolean;
  version: string;
  platform: string;
  arch: string;
  executable: string;
  isFile: (file: string) => boolean;
}): boolean {
  return input.packaged && !input.controlled && input.platform === "win32" && input.arch === "x64"
    && stable(input.version) && releases.startsWith("https://")
    && path.basename(path.dirname(input.executable)) === "app-" + input.version
    && input.isFile(updateExeFor(input.executable));
}

export function releaseFeed(version: string): string {
  if (!stable(version)) throw new Error("Invalid update version");
  return new URL("download/v" + version + "/", releases).href;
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
