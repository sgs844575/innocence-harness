import { createRequire } from "node:module";
import { cp, mkdir, copyFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { desktopBuild, product, project, withBuildDirectory } from "./desktopBuild.ts";

const require = createRequire(import.meta.url);
const { build, Platform, Arch } = require("electron-builder") as typeof import("electron-builder");
const icon = fileURLToPath(new URL("../../assets/icon.ico", import.meta.url));
const source = {
  provider: "generic" as const,
  url: project.repository.url.replace(/^git\+/, "").replace(/\.git$/, "") + "/releases/latest/download/",
  useMultipleRangeRequest: false,
};

/** 复用已经完成原生模块准备和插件装配的目录。预打包模式不会自动写入更新配置。 */
export async function stageInstaller(folder: string, work: string) {
  const payload = path.join(work, "application");
  await cp(folder, payload, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
  await writeFile(path.join(payload, "resources", "app-update.yml"), stringify({
    ...source, updaterCacheDirName: "innocenceharness-updater",
  }), { flag: "wx", encoding: "utf8" });
  return payload;
}

export function installerOptions(payload: string, output: string, include: string) {
  return {
    targets: Platform.WINDOWS.createTarget("nsis", Arch.x64),
    prepackaged: payload,
    publish: "never" as const,
    config: {
      appId: product,
      productName: product,
      electronVersion: project.devDependencies.electron as string,
      directories: { output, buildResources: path.dirname(icon) },
      win: {
        target: ["nsis"],
        artifactName: "InnocenceHarness-${version}-win-${arch}.${ext}",
        icon,
        verifyUpdateCodeSignature: true,
      },
      nsis: {
        include,
        oneClick: false,
        perMachine: false,
        allowElevation: true,
        allowToChangeInstallationDirectory: true,
        installerIcon: icon,
        uninstallerIcon: icon,
        installerHeaderIcon: icon,
        installerLanguages: ["en_US", "zh_CN"],
        runAfterFinish: true,
        createDesktopShortcut: true,
        createStartMenuShortcut: true,
        deleteAppDataOnUninstall: false,
        packElevateHelper: true,
        differentialPackage: true,
      },
      publish: source,
    },
  };
}

async function makeInstaller() {
  if (process.platform !== "win32" || process.arch !== "x64") throw new Error("安装向导仅支持 win32-x64 构建");
  const { folder, version, make } = desktopBuild();
  const { prepareInstallerInclude } = await import("./installer/prepare.ts");
  await withBuildDirectory(async (work) => {
    const payload = await stageInstaller(folder, work);
    const include = await prepareInstallerInclude(payload, work);
    const output = path.join(work, "artifacts");
    // 仅本次独立制作进程使用已校验的私有模板，避免修改依赖目录及其他构建的输入。
    const templates = require("app-builder-lib/out/targets/nsis/nsisUtil") as { nsisTemplatesDir: string };
    const previous = templates.nsisTemplatesDir;
    try {
      templates.nsisTemplatesDir = path.join(work, "templates");
      await build(installerOptions(payload, output, include));
    } finally {
      templates.nsisTemplatesDir = previous;
    }
    const name = `${product}-${version}-win-x64.exe`;
    const files = [name, name + ".blockmap", "latest.yml"];
    for (const file of files) {
      const info = await stat(path.join(output, file));
      if (!info.isFile() || !info.size) throw new Error("安装向导产物不完整");
    }
    const destination = path.join(make, "nsis", "x64");
    await mkdir(destination, { recursive: true });
    for (const file of files) await copyFile(path.join(output, file), path.join(destination, file));
    console.log("已生成安装向导", path.join(destination, name));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await makeInstaller();
}
