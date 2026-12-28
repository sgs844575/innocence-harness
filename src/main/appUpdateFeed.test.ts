import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { installerFile, installedUpdateKind, isUpdateInstall, latestStable, releaseFeed } from "./appUpdateFeed";

const install = {
  version: "0.1.20", platform: "win32", arch: "x64", packaged: true, controlled: false,
  executable: path.resolve("install", "app-0.1.20", "InnocenceHarness.exe"),
  isFile: (file: string) => file === path.resolve("install", "Update.exe"),
};
const manifest = (version: string) => "a".repeat(40) + " InnocenceHarness-" + version + "-full.nupkg 123456";

describe("稳定版发行源", () => {
  it("按完整安装布局识别向导和旧版，便携副本和受控运行均不启用", () => {
    const root = path.resolve("custom-install");
    const executable = path.join(root, "InnocenceHarness.exe");
    const uninstall = path.join(root, "Uninstall InnocenceHarness.exe");
    const config = path.join(root, "resources", "app-update.yml");
    const wizard = { ...install, executable, isFile: (file: string) => [uninstall, config].includes(file) };
    expect(installedUpdateKind(install)).toBe("legacy");
    expect(installedUpdateKind({ ...install, isFile: () => true })).toBe("legacy");
    expect(installedUpdateKind(wizard)).toBe("wizard");
    expect(isUpdateInstall(wizard)).toBe(true);
    for (const change of [
      { platform: "linux" }, { arch: "arm64" }, { controlled: true }, { packaged: false },
      { version: "0.2.0-beta.1" }, { version: "0.2.0+custom" },
      { isFile: (file: string) => file === uninstall }, { isFile: (file: string) => file === config },
    ]) expect(installedUpdateKind({ ...wizard, ...change })).toBeUndefined();
  });

  it("只有正式安装、包含更新程序的受支持构建才向外检查", () => {
    expect(isUpdateInstall(install)).toBe(true);
    for (const change of [
      { platform: "linux" }, { arch: "arm64" }, { packaged: false }, { controlled: true },
      { executable: path.resolve("portable", "InnocenceHarness.exe") }, { isFile: () => false },
      { version: "0.1.20-beta.1", executable: path.resolve("app-0.1.20-beta.1", "app.exe") },
    ]) expect(isUpdateInstall({ ...install, ...change })).toBe(false);
  });

  it("检查仅读取稳定清单，按语义化版本比较并固定下载地址", async () => {
    const request = vi.fn(async () => new Response("\uFEFF" + manifest("0.1.101") + "\r\n"));
    const version = await latestStable(install.version, request, new AbortController().signal);
    expect(version).toBe("0.1.101");
    expect(request).toHaveBeenCalledTimes(1);
    const feed = releaseFeed(version!);
    expect(feed.startsWith("https://")).toBe(true);
    expect(feed).toMatch(/\/releases\/download\/v0\.1\.101\/$/);
    expect(request).toHaveBeenCalledWith(feed.replace("download/v0.1.101/", "latest/download/RELEASES"),
      expect.objectContaining({ credentials: "omit", cache: "no-store", signal: expect.any(AbortSignal) }));
    for (const old of ["0.1.20", "0.1.9"]) {
      await expect(latestStable(install.version, async () => new Response(manifest(old)), new AbortController().signal)).resolves.toBeUndefined();
    }
  });

  it("拒绝预览版、畸形或多包清单及任意下载地址", async () => {
    const valid = manifest("0.1.21");
    for (const text of [
      "", "x".repeat(5000), valid.replace("123456", "0"), valid.replace("InnocenceHarness", "unknown"),
      valid + "\n" + valid, manifest("0.1.21-beta.1"), manifest("v1.2.3"), "x" + valid,
    ]) {
      await expect(latestStable(install.version, async () => new Response(text), new AbortController().signal)).rejects.toThrow();
    }
    for (const input of ["../v0.1.21", "https://unknown.invalid/", "0.1.21-beta.1", "1.2.3+test"]) {
      expect(() => releaseFeed(input)).toThrow();
    }
    await expect(latestStable(install.version, async () => new Response(valid, { status: 503 }), new AbortController().signal)).rejects.toThrow();
  });
});

describe("向导安装包清单", () => {
  const version = "0.2.0";
  const name = "InnocenceHarness-0.2.0-win-x64.exe";
  const sha512 = Buffer.alloc(64, 1).toString("base64");
  const file = { url: name, size: 123, sha512 };
  const info = { version, files: [file], path: name, sha512 };

  it("只接受指定版本的一份完整安装文件和一致的校验值", () => {
    expect(installerFile(version, info)).toEqual({ name, size: 123, sha512 });
    expect(installerFile(version, { ...info, files: [{ ...file, isAdminRightsRequired: true }] }))
      .toEqual({ name, size: 123, sha512 });
  });

  it("拒绝替换目标、跨目录、预览版、附加下载和不完整清单", () => {
    for (const url of [
      "", "../" + name, "sub/" + name, "..\\" + name, "/" + name, "D:\\" + name,
      "https://unknown.invalid/" + name, "//unknown.invalid/" + name, name + "?v=1", name + "#other",
      name.replace("x64", "arm64"), name.replace("0.2.0", "0.2.1"), "wrong.exe", name + ".partial",
    ]) {
      expect(() => installerFile(version, { ...info, path: url, files: [{ ...file, url }] })).toThrow();
    }
    for (const malformed of [
      null, {}, { ...info, version: "0.3.0" }, { ...info, version: "0.2.0-rc.1" },
      { ...info, files: [] }, { ...info, files: [file, file] }, { ...info, files: [null] },
      { ...info, path: undefined }, { ...info, path: "other.exe" }, { ...info, sha512: undefined },
      { ...info, packages: { x64: { path: "https://unknown.invalid/pkg" } } },
      ...[undefined, "bad", "00".repeat(64), Buffer.alloc(63).toString("base64"), sha512 + "\n"].map((digest) =>
        ({ ...info, sha512: digest, files: [{ ...file, sha512: digest }] })),
      ...[
        { size: undefined }, { size: 0 }, { size: -2 }, { size: 1.5 }, { size: "123" },
        { size: Number.MAX_SAFE_INTEGER + 1 }, { isAdminRightsRequired: "true" },
        { sha512: Buffer.alloc(64, 2).toString("base64") }, { path: "../other.exe" },
      ].map((change) => ({ ...info, files: [{ ...file, ...change }] })),
    ]) expect(() => installerFile(version, malformed)).toThrow();
  });
});
