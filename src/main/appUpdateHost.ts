import { app, autoUpdater, ipcMain, net, type WebContents } from "electron";
import { lstatSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { appUpdateChannels, type AppUpdateState } from "../shared/appUpdateIpc";
import { installedUpdateKind, latestStable, releaseFeed } from "./appUpdateFeed";
import { createInstallerUpdates } from "./appUpdateInstaller";
import { createAppUpdateService } from "./appUpdateService";

interface HostOptions {
  getOwner(): WebContents | undefined;
  controlled: boolean;
  firstRun: boolean;
  isBusy(): boolean;
  autoDownload(): boolean;
}

// 原生更新器一次只处理一个版本。事件可能早于检查函数返回，先注册再调用。
function downloadNative(version: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const detach = () => {
      app.off("quit", failed);
      autoUpdater.off("error", failed);
      autoUpdater.off("update-not-available", absent);
      autoUpdater.off("update-downloaded", ready);
    };
    function failed() {
      detach();
      reject(new Error("Update download failed"));
    }
    function absent() {
      detach();
      resolve(false);
    }
    function ready(_event: unknown, _notes: string, releaseName: string) {
      if (releaseName && releaseName !== version) return failed();
      detach();
      resolve(true);
    }
    // 原生下载无法取消。关机清理期间仍可能报错，保留处理器至下载结束或最终退出。
    app.once("quit", failed);
    autoUpdater.on("error", failed);
    autoUpdater.on("update-not-available", absent);
    autoUpdater.on("update-downloaded", ready);
    try {
      autoUpdater.setFeedURL({ url: releaseFeed(version) });
      void Promise.resolve(autoUpdater.checkForUpdates()).catch(failed);
    } catch {
      failed();
    }
  });
}

export function registerAppUpdates(options: HostOptions) {
  const version = app.getVersion();
  const kind = installedUpdateKind({
    platform: process.platform, arch: process.arch, packaged: app.isPackaged, executable: process.execPath,
    version, controlled: options.controlled,
    isFile(file) {
      try { return lstatSync(file).isFile(); } catch { return false; }
    },
  });
  const installer = kind === "wizard" ? createInstallerUpdates(version) : undefined;
  // 安装程序首启仍可能持有更新锁，手动检查也避开这个窗口。
  const readyAt = options.firstRun ? Date.now() + 15_000 : 0;
  const service = createAppUpdateService({
    supported: kind !== undefined,
    autoDownload: options.autoDownload,
    isBusy: options.isBusy,
    async latest(signal) {
      const wait = readyAt - Date.now();
      if (wait > 0) await delay(wait, undefined, { signal });
      return latestStable(version, (url, init) => net.fetch(url, init), signal);
    },
    download: installer?.download ?? downloadNative,
    quit: () => app.quit(),
    change(state) {
      const owner = options.getOwner();
      if (owner && !owner.isDestroyed()) owner.send(appUpdateChannels.changed, state);
    },
  });

  const handlers: Record<string, () => AppUpdateState> = {
    [appUpdateChannels.get]: service.state,
    [appUpdateChannels.check]: service.check,
    [appUpdateChannels.download]: service.download,
    [appUpdateChannels.install]: service.install,
  };
  for (const [channel, action] of Object.entries(handlers)) {
    ipcMain.handle(channel, (event) => {
      if (event.sender !== options.getOwner() || event.senderFrame !== event.sender.mainFrame) {
        throw new Error("Invalid update host");
      }
      return action();
    });
  }

  let stopped = false;
  let handedOff = false;
  return {
    stop(): void {
      if (stopped) return;
      stopped = true;
      service.stop();
      installer?.stop();
      for (const channel of Object.keys(handlers)) ipcMain.removeHandler(channel);
    },
    // 原生重启会直接拉起新进程。先经宿主原有的关机门禁释放会话、终端和单实例锁。
    restartAfterShutdown(): boolean {
      if (!stopped || handedOff || !service.restartRequested()) return false;
      handedOff = true;
      try {
        // 用户确认后到清理结束前可能又有回合启动。交接时仍忙则只退出本进程。
        if (options.isBusy()) return false;
        app.releaseSingleInstanceLock();
        if (installer) return installer.install();
        autoUpdater.quitAndInstall();
        return true;
      } catch {
        return false;
      }
    },
  };
}
