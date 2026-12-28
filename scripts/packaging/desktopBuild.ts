import { createRequire } from "node:module";
import { lstatSync, readFileSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { extractFile } = require("@electron/asar") as typeof import("@electron/asar");
const { valid } = require("semver") as { valid(value: string): string | null };
export const product = "InnocenceHarness";
export const project = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));

/** 便携、安装和旧版更新都只能封装本次构建的同一个应用。 */
export function desktopBuild(root = process.cwd(), version: string = project.version) {
  if (!valid(version) || valid(version) !== version || version.includes("-")) throw new Error("需要稳定版版本号");
  const folder = path.resolve(root, "out", product + "-win32-x64");
  const archive = path.join(folder, "resources", "app.asar");
  if (!lstatSync(folder).isDirectory() || !lstatSync(archive).isFile() ||
    !lstatSync(path.join(folder, product + ".exe")).isFile()) throw new Error("应用成品不完整");
  const pkg = JSON.parse(extractFile(archive, "package.json").toString("utf8"));
  if (pkg.version !== version || pkg.productName !== product) throw new Error("应用名称或版本与本次构建不一致");
  return { folder, version, make: path.resolve(root, "out", "make") };
}

export async function withBuildDirectory<T>(work: (folder: string) => Promise<T>): Promise<T> {
  const parent = await realpath(tmpdir());
  const folder = await mkdtemp(path.join(parent, "ih-build-"));
  try {
    return await work(folder);
  } finally {
    const resolved = await realpath(folder);
    if (resolved !== folder || path.dirname(resolved) !== parent || !path.basename(resolved).startsWith("ih-build-")) {
      throw new Error("临时制作目录发生变化，停止清理");
    }
    await rm(resolved, { recursive: true, force: true, maxRetries: 4 });
  }
}
