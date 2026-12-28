import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDirectory = "InnocenceHarness-win32-x64";
const maxManifestBytes = 4096;
const require = createRequire(import.meta.url);
const { valid } = require("semver") as { valid(input: string): string | null };
const { extractFile } = require("@electron/asar") as typeof import("@electron/asar");

/** 只接受规范的稳定版标签，避免把分支、预发布号或被归一化的版本发为正式版。 */
export function releaseVersion(ref: string): string {
  const prefix = "refs/tags/v";
  const version = valid(ref.slice(prefix.length));
  if (!version || ref !== prefix + version || version.includes("-")) {
    throw new Error("发布标签必须是 v主版本.次版本.修订号");
  }
  return version;
}

async function checksum(file: string, algorithm: "sha256" | "sha1" = "sha256"): Promise<string> {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** 只收集本次版本的安装包、压缩包及配套更新文件。 */
export async function stageRelease(out: string, version: string): Promise<void> {
  const archive = path.join(out, appDirectory, "resources", "app.asar");
  const packaged = JSON.parse(extractFile(archive, "package.json").toString("utf8"));
  if (packaged.version !== version) throw new Error(`应用版本 ${packaged.version} 与标签 ${version} 不一致`);

  const installer = path.join(out, "make", "squirrel.windows", "x64");
  const update = `InnocenceHarness-${version}-full.nupkg`;
  const manifest = path.join(installer, "RELEASES");
  const files = [
    path.join(installer, "InnocenceHarnessSetup.exe"),
    path.join(out, "make", "zip", "win32", "x64", `${appDirectory}-${version}.zip`),
    path.join(installer, update),
    manifest,
  ];
  for (const file of files) {
    const info = await lstat(file);
    if (!info.isFile() || !info.size || (file === manifest && info.size > maxManifestBytes)) {
      throw new Error(`无效发布文件 ${file}`);
    }
  }
  const index = (await readFile(manifest, "utf8")).trim();
  const size = (await lstat(path.join(installer, update))).size;
  // 更新协议要求首列匹配完整更新包的摘要。发布附件仍单独生成 SHA256SUMS。
  const digest = await checksum(path.join(installer, update), "sha1");
  if (index.slice(0, digest.length).toLowerCase() !== digest || index.slice(digest.length) !== ` ${update} ${size}`) {
    throw new Error("更新清单与当前版本的更新包不一致");
  }

  const dest = path.join(out, "release");
  await mkdir(dest);
  const sums: string[] = [];
  for (const file of files) {
    const name = path.basename(file);
    const target = path.join(dest, name);
    await copyFile(file, target);
    sums.push(`${await checksum(target)}  ${name}\n`);
  }
  await writeFile(path.join(dest, "SHA256SUMS"), sums.join(""), "utf8");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = releaseVersion(process.env.GITHUB_REF ?? "");
  if (process.argv[2] === "version") console.log(version);
  else if (process.argv[2] === "stage") await stageRelease(path.resolve("out"), version);
  else throw new Error("需要指定 version 或 stage");
}
