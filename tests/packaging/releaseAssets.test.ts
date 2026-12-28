import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createPackage } from "@electron/asar";
import { releaseVersion, stageRelease } from "../../scripts/packaging/releaseAssets.ts";
import { latestStable } from "../../src/main/appUpdateFeed";

const roots: string[] = [];
const version = "0.1.16";
const bundle = `InnocenceHarness-${version}-full.nupkg`;
const zip = `InnocenceHarness-win32-x64-${version}.zip`;
const setup = "InnocenceHarnessSetup.exe";
const updateChecksum = createHash("sha1").update("package").digest("hex");

async function fixture(appVersion = version) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "release-assets-"));
  roots.push(root);
  const installer = path.join(root, "make", "squirrel.windows", "x64");
  const portable = path.join(root, "make", "zip", "win32", "x64");
  const source = path.join(root, "source");
  const resources = path.join(root, "InnocenceHarness-win32-x64", "resources");
  for (const dir of [installer, portable, source, resources]) await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(source, "package.json"), JSON.stringify({ version: appVersion }));
  await createPackage(source, path.join(resources, "app.asar"));
  await fs.writeFile(path.join(installer, setup), "installer");
  await fs.writeFile(path.join(installer, bundle), "package");
  await fs.writeFile(path.join(installer, "RELEASES"), `${updateChecksum.toUpperCase()} ${bundle} 7\r\n`);
  await fs.writeFile(path.join(portable, zip), "archive");
  return { root, installer, portable };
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
  it("只收集指定架构与版本的四份文件，校验值覆盖全部发布字节", async () => {
    const { root, installer, portable } = await fixture();
    await fs.writeFile(path.join(installer, "debug.log"), "private");
    await fs.writeFile(path.join(portable, "previous.zip"), "stale");
    await stageRelease(root, version);
    const dir = path.join(root, "release");
    const assets = [setup, zip, bundle, "RELEASES"];
    expect((await fs.readdir(dir)).sort()).toEqual([...assets, "SHA256SUMS"].sort());
    const lines = await Promise.all(assets.map(async (name) => {
      const digest = createHash("sha256").update(await fs.readFile(path.join(dir, name))).digest("hex");
      return `${digest}  ${name}\n`;
    }));
    expect(await fs.readFile(path.join(dir, "SHA256SUMS"), "utf8")).toBe(lines.join(""));
    await expect(stageRelease(root, version)).rejects.toThrow();
  });

  it("拒绝实际应用与标签版本不一致的产物", async () => {
    const { root } = await fixture("0.1.5");
    await expect(stageRelease(root, version)).rejects.toThrow(/0\.1\.5/);
  });

  it("发布清单能被客户端识别，仅提示升级到较新的稳定版本", async () => {
    const { root } = await fixture();
    await stageRelease(root, version);
    const manifest = await fs.readFile(path.join(root, "release", "RELEASES"), "utf8");
    const check = (current: string) => latestStable(current, async () => new Response(manifest), new AbortController().signal);
    await expect(check("0.1.15")).resolves.toBe(version);
    await expect(check(version)).resolves.toBeUndefined();
    await expect(check("0.1.17")).resolves.toBeUndefined();
  });

  it.each(["missing", "empty", "stale", "same-size", "invalid-hash", "extra-row", "oversized"])('拒绝不完整的发布文件 %s', async (failure) => {
    const { root, installer, portable } = await fixture();
    if (failure === "missing") await fs.unlink(path.join(portable, zip));
    if (failure === "empty") await fs.truncate(path.join(installer, setup));
    if (failure === "stale") await fs.writeFile(path.join(installer, "RELEASES"), `${updateChecksum} stale.nupkg 7`);
    if (failure === "same-size") await fs.writeFile(path.join(installer, bundle), "changed");
    if (failure === "invalid-hash") await fs.writeFile(path.join(installer, "RELEASES"), `AABBCC ${bundle} 7`);
    if (failure === "extra-row") await fs.appendFile(path.join(installer, "RELEASES"), `${updateChecksum} ${bundle} 7`);
    if (failure === "oversized") await fs.appendFile(path.join(installer, "RELEASES"), " ".repeat(4096));
    await expect(stageRelease(root, version)).rejects.toThrow();
    await expect(fs.stat(path.join(root, "release", "SHA256SUMS"))).rejects.toThrow();
  });
});
