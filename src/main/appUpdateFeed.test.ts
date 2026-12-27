import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { isUpdateInstall, latestStable, releaseFeed } from "./appUpdateFeed";

const install = {
  version: "0.1.20", platform: "win32", arch: "x64", packaged: true, controlled: false,
  executable: path.resolve("install", "app-0.1.20", "InnocenceHarness.exe"),
  isFile: (file: string) => file === path.resolve("install", "Update.exe"),
};
const manifest = (version: string) => "a".repeat(40) + " InnocenceHarness-" + version + "-full.nupkg 123456";

describe("稳定版发行源", () => {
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
