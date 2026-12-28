import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, lstat, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";
import { parseDocument } from "yaml";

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

/** 以待发布的实际字节重新分块，核对解压后的完整差分图、安装包大小和摘要。 */
async function verifyWizard(dir: string, version: string, name: string) {
  const { buildBlockMap } = require("app-builder-lib/out/targets/blockmap/blockmap") as typeof import("app-builder-lib/out/targets/blockmap/blockmap");
  const reference = path.join(dir, "expected.blockmap");
  const { size, sha512 } = await buildBlockMap(path.join(dir, name), "gzip", reference);
  const expected = gunzipSync(await readFile(reference));
  await unlink(reference);
  const map = path.join(dir, name + ".blockmap");
  if ((await lstat(map)).size > expected.length * 2
    || !gunzipSync(await readFile(map), { maxOutputLength: expected.length }).equals(expected)) {
    throw new Error("安装包差分图与当前文件不一致");
  }

  const document = parseDocument(await readFile(path.join(dir, "latest.yml"), "utf8"));
  if (document.errors.length || document.warnings.length) throw new Error("安装包更新清单无法解析");
  const info = document.toJS({ maxAliasCount: 0 });
  const admin = info?.files?.[0]?.isAdminRightsRequired;
  // 对照生成器的单文件清单，只允许附加发布日期和布尔型提权标志。
  const file = { url: name, sha512, size, ...(typeof admin === "boolean" ? { isAdminRightsRequired: admin } : {}) };
  if (!size || !isDeepStrictEqual(info, {
    version, files: [file], path: name, sha512,
    ...(typeof info?.releaseDate === "string" ? { releaseDate: info.releaseDate } : {}),
  })) {
    throw new Error("安装包更新清单与当前文件不一致");
  }
}

async function verifyLegacy(dir: string, update: string) {
  const index = (await readFile(path.join(dir, "RELEASES"), "utf8")).trim();
  const file = path.join(dir, update);
  const { size } = await lstat(file);
  // 旧更新协议要求首列匹配完整更新包的摘要。发布附件仍单独生成 SHA256SUMS。
  const digest = await checksum(file, "sha1");
  if (index.slice(0, digest.length).toLowerCase() !== digest || index.slice(digest.length) !== ` ${update} ${size}`) {
    throw new Error("更新清单与当前版本的更新包不一致");
  }
}

/** 只收集本次版本的安装包、压缩包及配套更新文件。全部核对通过后再公开目录。 */
export async function stageRelease(out: string, version: string): Promise<void> {
  releaseVersion("refs/tags/v" + version);
  const archive = path.join(out, appDirectory, "resources", "app.asar");
  const packaged = JSON.parse(extractFile(archive, "package.json").toString("utf8"));
  if (packaged.version !== version) throw new Error(`应用版本 ${packaged.version} 与标签 ${version} 不一致`);

  const installer = path.join(out, "make", "nsis", "x64");
  const legacy = path.join(out, "make", "legacy", "x64");
  const setup = `InnocenceHarness-${version}-win-x64.exe`;
  const update = `InnocenceHarness-${version}-full.nupkg`;
  // 顺序与发布阶段逐项计算 SHA256SUMS 的白名单一致。
  const files = [
    path.join(installer, setup),
    path.join(installer, setup + ".blockmap"),
    path.join(installer, "latest.yml"),
    path.join(out, "make", "zip", "win32", "x64", `${appDirectory}-${version}.zip`),
    path.join(legacy, update),
    path.join(legacy, "RELEASES"),
  ];
  const dest = path.join(out, "release");
  if (existsSync(dest)) throw new Error("发布目录已存在");
  const staging = await mkdtemp(path.join(out, ".release-"));
  try {
    for (const file of files) {
      const name = path.basename(file);
      const info = await lstat(file);
      const manifest = name === "RELEASES" || name === "latest.yml";
      if (!info.isFile() || !info.size || (manifest && info.size > maxManifestBytes)) {
        throw new Error(`无效发布文件 ${file}`);
      }
      await copyFile(file, path.join(staging, name));
    }
    await verifyWizard(staging, version, setup);
    await verifyLegacy(staging, update);
    const sums: string[] = [];
    for (const file of files) {
      const name = path.basename(file);
      sums.push(`${await checksum(path.join(staging, name))}  ${name}\n`);
    }
    await writeFile(path.join(staging, "SHA256SUMS"), sums.join(""), "utf8");
    await rename(staging, dest);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const version = releaseVersion(process.env.GITHUB_REF ?? "");
  if (process.argv[2] === "version") console.log(version);
  else if (process.argv[2] === "stage") await stageRelease(path.resolve("out"), version);
  else throw new Error("需要指定 version 或 stage");
}
