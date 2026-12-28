import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createPackage } from "@electron/asar";
import { parse } from "yaml";
import { scripts } from "../../package.json";
import { desktopBuild, withBuildDirectory } from "../../scripts/packaging/desktopBuild.ts";
import { installerOptions, stageInstaller } from "../../scripts/packaging/desktopInstaller.ts";
import { verifyInstallerIdentity } from "../../scripts/packaging/verifyInstaller.ts";
import { makeLegacyFeed } from "../../scripts/packaging/legacyFeed.ts";

const roots: string[] = [];
const product = "InnocenceHarness";
const version = "1.0.10";

async function fixture() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "desktop-build-"));
  roots.push(base);
  const source = path.join(base, "app");
  const folder = path.join(base, "out", product + "-win32-x64");
  await fs.mkdir(source);
  await fs.mkdir(path.join(folder, "resources"), { recursive: true });
  await fs.writeFile(path.join(source, "package.json"), JSON.stringify({ version, productName: product }));
  await fs.writeFile(path.join(folder, product + ".exe"), "fixture");
  await createPackage(source, path.join(folder, "resources", "app.asar"));
  return { base, folder };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe("安装向导制作", () => {
  it("常规制作不生成旧版安装器，单独保留老客户端更新步骤", () => {
    expect(scripts.postmake).toContain("scripts/packaging/desktopInstaller.ts");
    expect(scripts["make:legacy-feed"]).toContain("scripts/packaging/legacyFeed.ts");
    expect(typeof makeLegacyFeed).toBe("function");
    expect(scripts.premake).toContain("build:plugins");
  });

  it("按成品版本选择安装源并拒绝遗留的旧版本", async () => {
    const { base, folder } = await fixture();
    expect(desktopBuild(base, version)).toMatchObject({ folder, version });
    expect(() => desktopBuild(base, "1.0.11")).toThrow();
    expect(() => desktopBuild(base, "1.0.10-pre.1")).toThrow();
    await fs.unlink(path.join(folder, product + ".exe"));
    expect(() => desktopBuild(base, version)).toThrow();
  });

  it("选择范围、目录、运行选项与原生双语向导对应，制作时不发布", () => {
    const options = installerOptions("payload", "out", "fixture.nsh");
    expect(options.publish).toBe("never");
    expect(options.prepackaged).toBe("payload");
    expect(options.config).toMatchObject({
      appId: product, directories: { output: "out" }, win: {
        target: ["nsis"], artifactName: "InnocenceHarness-${version}-win-${arch}.${ext}",
      },
      nsis: {
        oneClick: false, allowToChangeInstallationDirectory: true, perMachine: false,
        allowElevation: true, runAfterFinish: true, deleteAppDataOnUninstall: false,
        installerLanguages: ["en_US", "zh_CN"], include: "fixture.nsh", differentialPackage: true,
        installerIcon: expect.stringMatching(/icon\.ico$/), uninstallerIcon: expect.stringMatching(/icon\.ico$/),
      },
      publish: { provider: "generic", useMultipleRangeRequest: false, url: expect.stringMatching(/^https:\/\//) },
    });
  });

  it("安装专用更新配置不写进便携包，失败也清理临时目录", async () => {
    const { folder } = await fixture();
    let workspace = "";
    await expect(withBuildDirectory(async (work) => {
      workspace = work;
      const payload = await stageInstaller(folder, work);
      const config = parse(await fs.readFile(path.join(payload, "resources/app-update.yml"), "utf8"));
      expect(config).toMatchObject({
        updaterCacheDirName: "innocenceharness-updater", provider: "generic", useMultipleRangeRequest: false,
      });
      expect(config.url).toMatch(/\/releases\/latest\/download\/$/);
      expect(await fs.readFile(path.join(payload, product + ".exe"), "utf8")).toBe("fixture");
      throw new Error("fixture interrupted");
    })).rejects.toThrow("fixture interrupted");
    await expect(fs.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(fs.stat(path.join(folder, "resources/app-update.yml"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["app", "archive", "metadata", "portable", "uninstaller", "elevation", "icon"])("核验解出的成品时拒绝文件错配 %s", async (mode) => {
    const { folder } = await fixture();
    await withBuildDirectory(async (work) => {
      const payload = await stageInstaller(folder, work);
      const uninstaller = path.join(payload, "Uninstall InnocenceHarness.exe");
      const elevation = path.join(payload, "resources/elevate.exe");
      const icon = path.join(payload, "uninstallerIcon.ico");
      for (const file of [uninstaller, elevation, icon]) await fs.writeFile(file, "fixture");
      await verifyInstallerIdentity(folder, payload);
      if (mode === "uninstaller") await fs.unlink(uninstaller);
      if (mode === "elevation") await fs.truncate(elevation);
      if (mode === "icon") await fs.unlink(icon);
      if (mode === "app") await fs.writeFile(path.join(payload, product + ".exe"), "changed");
      if (mode === "archive") await fs.writeFile(path.join(payload, "resources", "app.asar"), "changed");
      if (mode === "metadata") await fs.writeFile(path.join(payload, "resources", "app-update.yml"), "url: file:///other");
      if (mode === "portable") await fs.writeFile(path.join(folder, "resources", "app-update.yml"), "unexpected");
      await expect(verifyInstallerIdentity(folder, payload)).rejects.toThrow();
    });
  });
});
