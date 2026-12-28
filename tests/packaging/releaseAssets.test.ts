import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createPackage } from "@electron/asar";
import { buildBlockMap } from "app-builder-lib/out/targets/blockmap/blockmap";
import { parse, stringify } from "yaml";
import { releaseVersion, stageRelease } from "../../scripts/packaging/releaseAssets.ts";
import { installerFile, latestStable } from "../../src/main/appUpdateFeed";

const roots: string[] = [];
const version = "0.1.16";
const bundle = `InnocenceHarness-${version}-full.nupkg`;
const zip = `InnocenceHarness-win32-x64-${version}.zip`;
const setup = `InnocenceHarness-${version}-win-x64.exe`;
const blocks = `${setup}.blockmap`;
const latest = "latest.yml";
const sha512 = createHash("sha512").update("installer").digest("base64");
const file = { url: setup, size: 9, sha512 };
const info = { version, files: [file], path: setup, sha512, releaseDate: "2026-12-28T00:00:00.000Z" };
const updateChecksum = createHash("sha1").update("package").digest("hex");

async function fixture(appVersion = version) {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "release-assets-"));
  roots.push(workspace);
  const root = path.join(workspace, "out");
  const installer = path.join(root, "make", "nsis", "x64");
  const legacy = path.join(root, "make", "legacy", "x64");
  const portable = path.join(root, "make", "zip", "win32", "x64");
  const source = path.join(root, "source");
  const resources = path.join(root, "InnocenceHarness-win32-x64", "resources");
  for (const dir of [installer, legacy, portable, source, resources]) await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(source, "package.json"), JSON.stringify({ version: appVersion }));
  await createPackage(source, path.join(resources, "app.asar"));
  await fs.writeFile(path.join(installer, setup), "installer");
  await buildBlockMap(path.join(installer, setup), "gzip", path.join(installer, blocks));
  await fs.writeFile(path.join(installer, latest), stringify(info));
  await fs.writeFile(path.join(legacy, bundle), "package");
  await fs.writeFile(path.join(legacy, "RELEASES"), `${updateChecksum.toUpperCase()} ${bundle} 7\r\n`);
  await fs.writeFile(path.join(portable, zip), "archive");
  return { root, installer, legacy, portable };
}

afterEach(async () => {
  for (const dir of roots.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

describe("发布版本", () => {
  it("从稳定版标签取得打包版本", () => {
    expect(releaseVersion("refs/tags/v0.1.16")).toBe(version);
    expect(releaseVersion("refs/tags/v12.30.0")).toBe("12.30.0");
  });

  it.each(["refs/heads/v1.2.3", "refs/tags/1.2.3", "refs/tags/v01.2.3", "refs/tags/v1.2.3-rc.1", "refs/tags/v1.2.3+build", "refs/tags/v1.2", ""])('拒绝不支持的引用 "%s"', (ref) => {
    expect(() => releaseVersion(ref)).toThrow();
  });
});

describe("发布文件", () => {
  it("发布脚本可以直接使用标签版本从独立工作区收集产物", async () => {
    const { root } = await fixture();
    const script = fileURLToPath(new URL("../../scripts/packaging/releaseAssets.ts", import.meta.url));
    const invoke = (operation: string) => promisify(execFile)(process.execPath, ["--experimental-strip-types", script, operation], {
      cwd: path.dirname(root), env: { ...process.env, GITHUB_REF: "refs/tags/v" + version }, windowsHide: true,
    });
    expect((await invoke("version")).stdout.trim()).toBe(version);
    await invoke("stage");
    expect(await fs.readFile(path.join(root, "release", "SHA256SUMS"), "utf8")).toContain(setup);
  });

  it("只收集指定架构与版本的六份文件，校验值覆盖全部发布字节", async () => {
    const { root, installer, legacy, portable } = await fixture();
    await fs.writeFile(path.join(installer, "debug.log"), "private");
    await fs.writeFile(path.join(legacy, "InnocenceHarnessSetup.exe"), "old installer");
    await fs.writeFile(path.join(portable, "previous.zip"), "stale");
    await stageRelease(root, version);
    const dir = path.join(root, "release");
    const assets = [setup, blocks, latest, zip, bundle, "RELEASES"];
    expect((await fs.readdir(dir)).sort()).toEqual([...assets, "SHA256SUMS"].sort());
    const lines = await Promise.all(assets.map(async (name) => {
      const source = name === zip ? portable : [bundle, "RELEASES"].includes(name) ? legacy : installer;
      const bytes = await fs.readFile(path.join(source, name));
      expect(await fs.readFile(path.join(dir, name))).toEqual(bytes);
      const digest = createHash("sha256").update(bytes).digest("hex");
      return `${digest}  ${name}\n`;
    }));
    expect(await fs.readFile(path.join(dir, "SHA256SUMS"), "utf8")).toBe(lines.join(""));
    await expect(stageRelease(root, version)).rejects.toThrow();
  });

  it("直接传入的版本也必须是规范稳定版本", async () => {
    const { root } = await fixture();
    await expect(stageRelease(root, version + "-beta")).rejects.toThrow(/发布标签/);
  });

  it("拒绝实际应用与标签版本不一致的产物", async () => {
    const { root } = await fixture("0.1.5");
    await expect(stageRelease(root, version)).rejects.toThrow(/0\.1\.5/);
  });

  it("向导和旧安装都能识别同一个版本的发布清单", async () => {
    const { root, installer } = await fixture();
    await fs.writeFile(path.join(installer, latest), stringify({ ...info, files: [{ ...file, isAdminRightsRequired: true }] }));
    await stageRelease(root, version);
    const update = parse(await fs.readFile(path.join(root, "release", latest), "utf8"));
    expect(installerFile(version, update)).toEqual({ name: setup, size: 9, sha512 });
    const manifest = await fs.readFile(path.join(root, "release", "RELEASES"), "utf8");
    const check = (current: string) => latestStable(current, async () => new Response(manifest), new AbortController().signal);
    await expect(check("0.1.15")).resolves.toBe(version);
    await expect(check(version)).resolves.toBeUndefined();
    await expect(check("0.1.17")).resolves.toBeUndefined();
  });

  it.each(["missing", "empty", "stale", "same-size", "invalid-hash", "extra-row", "oversized"])('拒绝不完整的发布文件 %s', async (failure) => {
    const { root, installer, legacy, portable } = await fixture();
    if (failure === "missing") await fs.unlink(path.join(portable, zip));
    if (failure === "empty") await fs.truncate(path.join(installer, setup));
    if (failure === "stale") await fs.writeFile(path.join(legacy, "RELEASES"), `${updateChecksum} stale.nupkg 7`);
    if (failure === "same-size") await fs.writeFile(path.join(legacy, bundle), "changed");
    if (failure === "invalid-hash") await fs.writeFile(path.join(legacy, "RELEASES"), `AABBCC ${bundle} 7`);
    if (failure === "extra-row") await fs.appendFile(path.join(legacy, "RELEASES"), `${updateChecksum} ${bundle} 7`);
    if (failure === "oversized") await fs.appendFile(path.join(legacy, "RELEASES"), " ".repeat(4096));
    await expect(stageRelease(root, version)).rejects.toThrow();
    await expect(fs.stat(path.join(root, "release", "SHA256SUMS"))).rejects.toThrow();
  });

  it.each([setup, blocks, latest, zip, bundle, "RELEASES"])("拒绝空文件 %s", async (name) => {
    const { root, installer, legacy, portable } = await fixture();
    const source = name === zip ? portable : [bundle, "RELEASES"].includes(name) ? legacy : installer;
    await fs.truncate(path.join(source, name));
    await expect(stageRelease(root, version)).rejects.toThrow();
    await expect(fs.stat(path.join(root, "release"))).rejects.toThrow();
  });

  it.each([
    ["清单版本", { ...info, version: "0.2.0" }],
    ["安装路径", { ...info, path: "../" + setup }],
    ["安装文件地址", { ...info, files: [{ ...file, url: "elsewhere/" + setup }] }],
    ["附加文件", { ...info, files: [file, { ...file }] }],
    ["附加包", { ...info, packages: {} }],
    ["替代地址", { ...info, files: [{ ...file, path: "other.exe" }] }],
    ["大小错误", { ...info, files: [{ ...file, size: 10 }] }],
    ["非数值大小", { ...info, files: [{ ...file, size: "9" }] }],
    ["缺少旧式摘要", { ...info, sha512: undefined }],
    ["文件摘要", { ...info, files: [{ ...file, sha512: "bad" }] }],
    ["管理员权限标记", { ...info, files: [{ ...file, isAdminRightsRequired: "false" }] }],
  ])("拒绝与本次向导安装包不符的%s", async (_, metadata) => {
    const { root, installer } = await fixture();
    await fs.writeFile(path.join(installer, latest), stringify(metadata));
    await expect(stageRelease(root, version)).rejects.toThrow(/清单/);
    await expect(fs.stat(path.join(root, "release"))).rejects.toThrow();
  });

  it.each(["duplicate", "multiple", "alias", "oversized"])("拒绝无法唯一读取的更新清单 %s", async (failure) => {
    const { root, installer } = await fixture();
    const manifest = path.join(installer, latest);
    if (failure === "duplicate") await fs.appendFile(manifest, `version: ${version}\n`);
    if (failure === "multiple") await fs.appendFile(manifest, "---\n" + stringify(info));
    if (failure === "alias") await fs.writeFile(manifest, stringify({ ...info, files: [file, file] }));
    if (failure === "oversized") await fs.appendFile(manifest, " ".repeat(4096));
    await expect(stageRelease(root, version)).rejects.toThrow();
    await expect(fs.stat(path.join(root, "release"))).rejects.toThrow();
  });

  it("安装包和差分图同时替换且大小不变时仍须核对安装包的真实摘要", async () => {
    const { root, installer } = await fixture();
    const exe = path.join(installer, setup);
    await fs.writeFile(exe, "different");
    await buildBlockMap(exe, "gzip", path.join(installer, blocks));
    await expect(stageRelease(root, version)).rejects.toThrow(/清单/);
    await expect(fs.stat(path.join(root, "release"))).rejects.toThrow();
  });

  it.each(["uncompressed", "invalid", "previous"])("拒绝损坏或错配的差分图 %s", async (failure) => {
    const { root, installer } = await fixture();
    const map = path.join(installer, blocks);
    if (failure === "previous") {
      const previous = path.join(installer, "old.exe");
      await fs.writeFile(previous, "different");
      await buildBlockMap(previous, "gzip", map);
    } else {
      await fs.writeFile(map, failure === "invalid" ? gzipSync("{}") : "invalid");
    }
    await expect(stageRelease(root, version)).rejects.toThrow();
    await expect(fs.stat(path.join(root, "release"))).rejects.toThrow();
  });
});
