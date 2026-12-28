import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, lstatSync, type Stats } from "node:fs";
import { copyFile, lstat, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { CancellationToken, NsisUpdater as InstallerClient } from "electron-updater";
import { gt } from "semver";
import { installerFile, releaseFeed } from "./appUpdateFeed";

interface ReadyInstaller {
  client: InstallerClient;
  file: string;
  stamp: Stats;
}

/** 缓存命中和差分下载都核对最终文件，避免错误路径、部分文件或摘要不符时误报可安装。 */
async function verifyInstaller(
  files: string[],
  expected: ReturnType<typeof installerFile>,
  signal: AbortSignal,
): Promise<Pick<ReadyInstaller, "file" | "stamp">> {
  const [file] = files;
  if (files.length !== 1 || !file || !path.isAbsolute(file) || path.normalize(file) !== file
    || path.basename(file) !== expected.name) throw new Error("Invalid installer path");
  const stamp = await lstat(file);
  if (!stamp.isFile() || stamp.size !== expected.size) throw new Error("Invalid installer size");
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(file, { signal })) hash.update(chunk);
  if (hash.digest("base64") !== expected.sha512) throw new Error("Installer checksum mismatch");
  return { file, stamp };
}

// 更新库在下一次下载前会清空 pending。由当前用户保留与差分图匹配的安装文件，
// 避免提权后的向导写用户缓存。缓存不可写时仍能安装，下次可回退为完整下载。
async function cacheInstaller(file: string, signal: AbortSignal) {
  const local = process.env.LOCALAPPDATA;
  if (!local || !path.isAbsolute(local)) return;
  const cache = path.join(local, "innocenceharness-updater");
  const pending = path.join(cache, "pending");
  if (path.dirname(file) !== pending || !(await lstat(cache)).isDirectory() || !(await lstat(pending)).isDirectory()) return;
  const temp = path.join(cache, randomUUID() + ".tmp");
  await copyFile(file, temp, constants.COPYFILE_EXCL);
  try {
    signal.throwIfAborted();
    await rename(temp, path.join(cache, "installer.exe"));
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

/** 仅用于向导安装。版本发现、自动下载偏好、忙碌检查和显式重启均由宿主统一管理。 */
export function createInstallerUpdates(current: string) {
  const shutdown = new AbortController();
  let pending: CancellationToken | undefined;
  let ready: ReadyInstaller | undefined;
  return {
    async download(version: string): Promise<boolean> {
      const url = releaseFeed(version);
      if (!gt(version, current)) throw new Error("Invalid update version");
      const { NsisUpdater: Client } = await import("electron-updater");
      shutdown.signal.throwIfAborted();
      const client = new Client();
      client.logger = null;
      // 同一台机器可能同时存在用户安装和全局安装，升级只覆盖当前运行的副本。
      client.installDirectory = path.dirname(process.execPath);
      client.autoDownload = false;
      client.autoInstallOnAppQuit = false;
      client.allowPrerelease = false;
      client.allowDowngrade = false;
      client.disableWebInstaller = true;
      client.disableDifferentialDownload = false;
      client.previousBlockmapBaseUrlOverride = releaseFeed(current);
      client.setFeedURL({ provider: "generic", url, useMultipleRangeRequest: false });

      // 版本清单检查结束后才有取消令牌。关机期间收到的清单绝不能触发下载。
      const check = await client.checkForUpdates();
      if (!check) throw new Error("Update check unavailable");
      const token = check.cancellationToken;
      if (shutdown.signal.aborted) {
        token?.cancel();
        return false;
      }
      const expected = installerFile(version, check.updateInfo);
      if (!check.isUpdateAvailable) return false;
      if (!token || token.cancelled) throw new Error("Update download unavailable");
      pending = token;
      try {
        const files = await client.downloadUpdate(token);
        shutdown.signal.throwIfAborted();
        const verified = await verifyInstaller(files, expected, shutdown.signal);
        shutdown.signal.throwIfAborted();
        await cacheInstaller(verified.file, shutdown.signal).catch(() => undefined);
        shutdown.signal.throwIfAborted();
        ready = { client, ...verified };
        return true;
      } finally {
        pending = undefined;
        token.dispose();
      }
    },
    stop(): void {
      shutdown.abort();
      try { pending?.cancel(); } catch { /* 已关闭的连接可能拒绝取消，不得阻断宿主清理。 */ }
    },
    install(): boolean {
      if (!shutdown.signal.aborted || !ready) return false;
      const { client, file, stamp } = ready;
      ready = undefined;
      // 等待用户确认及宿主清理期间，文件可能已被清理或替换。
      const now = lstatSync(file);
      if (!now.isFile() || now.dev !== stamp.dev || now.ino !== stamp.ino || now.size !== stamp.size
        || now.mtimeMs !== stamp.mtimeMs || now.ctimeMs !== stamp.ctimeMs) return false;
      client.quitAndInstall(true, true);
      return true;
    },
  };
}
