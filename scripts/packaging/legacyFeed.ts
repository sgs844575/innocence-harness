import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MakerSquirrel as FeedMaker } from "@electron-forge/maker-squirrel";
import { desktopBuild, product, project, withBuildDirectory } from "./desktopBuild.ts";

/** 已发布客户端仍使用旧清单。兼容步骤的临时安装器不进入分发目录。 */
export async function makeLegacyFeed() {
  const { folder, make, version } = desktopBuild();
  await withBuildDirectory(async (work) => {
    const maker = new FeedMaker({
      name: product, setupExe: "compatibility.exe",
      setupIcon: path.resolve("assets", "icon.ico"),
      iconUrl: "https://raw.githubusercontent.com/sgs844575/innocence-harness/main/assets/icon.ico",
    });
    await maker.prepareConfig("x64");
    const assets = await maker.make({
      dir: folder, makeDir: work, targetPlatform: "win32", targetArch: "x64", appName: product,
      packageJSON: project,
      forgeConfig: { packagerConfig: { executableName: product } } as Parameters<typeof maker.make>[0]["forgeConfig"],
    });
    const destination = path.join(make, "legacy", "x64");
    await mkdir(destination, { recursive: true });
    for (const name of [`${product}-${version}-full.nupkg`, "RELEASES"]) {
      const source = assets.find((file) => path.basename(file) === name);
      if (!source) throw new Error(`缺少旧版更新文件 ${name}`);
      await copyFile(source, path.join(destination, name));
    }
    console.log("旧版更新源已生成", destination);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await import("./ensureSquirrel7z.ts");
  await makeLegacyFeed();
}
