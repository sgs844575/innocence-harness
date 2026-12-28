import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse } from "yaml";
import { desktopBuild, product, project, withBuildDirectory } from "./desktopBuild.ts";
import { verifyRuntimeResources } from "./verifyRuntimeResources.ts";

const execute = promisify(execFile);
const archiveTool = path.resolve("node_modules/electron-winstaller/vendor/7z.exe");
const outerFiles = [`Uninstall ${product}.exe`, "uninstallerIcon.ico"];

async function requireFile(file: string) {
  const stat = await lstat(file);
  if (!stat.isFile() || !stat.size) throw new Error(`无效的程序文件 ${file}`);
}

async function digest(file: string) {
  await requireFile(file);
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}

/** 从实际安装器解出内嵌应用，不执行安装或改写用户的系统配置。 */
export async function unpackInstaller(installer: string, work: string) {
  const payload = path.join(work, "unpacked");
  const options = { windowsHide: true, cwd: work };
  await execute(archiveTool, ["e", "-y", "-bso0", "-r", installer, "app-64.7z", "guard.exe"], options);
  const archive = path.join(work, "app-64.7z");
  await requireFile(archive);
  await requireFile(path.join(work, "guard.exe"));
  await execute(archiveTool, ["x", "-y", "-bso0", "-o" + payload, archive], options);
  // 卸载入口和图标与压缩的应用分开内嵌，实际安装时放在应用根目录。
  await execute(archiveTool, ["e", "-y", "-bso0", "-r", "-o" + payload, installer, ...outerFiles], options);
  return payload;
}

export async function verifyInstallerIdentity(folder: string, payload: string) {
  const updater = path.join("resources", "app-update.yml");
  for (const file of [...outerFiles, updater, "resources/elevate.exe"]) await requireFile(path.join(payload, file));
  const config = parse(await readFile(path.join(payload, updater), "utf8"));
  const origin = project.repository.url.replace(/^git\+/, "").replace(/\.git$/, "");
  if (config?.provider !== "generic" || config.useMultipleRangeRequest !== false ||
      config.updaterCacheDirName !== "innocenceharness-updater" || config.url !== origin + "/releases/latest/download/") {
    throw new Error("安装版更新配置无效");
  }
  const portable = await lstat(path.join(folder, updater)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (portable) throw new Error("便携版混入安装更新配置");
  for (const file of [product + ".exe", "resources/app.asar"]) {
    if (await digest(path.join(payload, file)) !== await digest(path.join(folder, file))) {
      throw new Error(`安装程序与本次成品不匹配 ${file}`);
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { folder, make, version } = desktopBuild();
  const installer = path.join(make, "nsis", "x64", `${product}-${version}-win-x64.exe`);
  await withBuildDirectory(async (work) => {
    const payload = await unpackInstaller(installer, work);
    await verifyInstallerIdentity(folder, payload);
    const result = verifyRuntimeResources(path.resolve("build/dist/resources"), path.join(payload, "resources"));
    console.log("安装包内容核验通过", result);
  });
}
