import type { AppUpdateState } from "../shared/appUpdateIpc";

interface UpdatePorts {
  supported: boolean;
  autoDownload(): boolean;
  isBusy(): boolean;
  latest(signal: AbortSignal): Promise<string | undefined>;
  /** 清单与原生下载之间可能已无新版本。 */
  download(version: string): Promise<boolean>;
  change(state: AppUpdateState): void;
  quit(): void;
}

export function createAppUpdateService(ports: UpdatePorts) {
  const controller = new AbortController();
  let state: AppUpdateState = { phase: ports.supported ? "idle" : "unsupported" };
  let startup: ReturnType<typeof setTimeout> | undefined;
  let periodic: ReturnType<typeof setInterval> | undefined;
  let activity: ReturnType<typeof setInterval> | undefined;

  function publish(next: AppUpdateState): void {
    if (controller.signal.aborted) return;
    state = next;
    ports.change(next);
  }

  function refreshActivity(): void {
    if (state.phase !== "ready" || controller.signal.aborted) return;
    const busy = ports.isBusy();
    if (busy !== state.busy) publish({ ...state, busy });
  }

  async function runDownload(version: string): Promise<void> {
    publish({ phase: "downloading", version });
    try {
      const ready = await ports.download(version);
      if (controller.signal.aborted) return;
      if (!ready) return publish({ phase: "current" });
      clearTimeout(startup);
      clearInterval(periodic);
      activity = setInterval(refreshActivity, 1500);
      publish({ phase: "ready", version, busy: ports.isBusy() });
    } catch {
      publish({ phase: "failed", action: "download" });
    }
  }

  async function runCheck(): Promise<void> {
    publish({ phase: "checking" });
    try {
      const version = await ports.latest(controller.signal);
      if (controller.signal.aborted) return;
      if (!version) return publish({ phase: "current" });
      if (ports.autoDownload()) return runDownload(version);
      publish({ phase: "available", version });
    } catch {
      publish({ phase: "failed", action: "check" });
    }
  }

  function check(): AppUpdateState {
    if (!controller.signal.aborted && (state.phase === "idle" || state.phase === "current"
      || state.phase === "failed" || state.phase === "available")) void runCheck();
    return state;
  }

  if (ports.supported) {
    const tick = () => { if (ports.autoDownload()) check(); };
    startup = setTimeout(tick, 30_000);
    periodic = setInterval(tick, 6 * 3600_000);
  }

  return {
    state(): AppUpdateState {
      refreshActivity();
      return state;
    },
    check,
    download(): AppUpdateState {
      if (!controller.signal.aborted && state.phase === "available") void runDownload(state.version);
      return state;
    },
    install(): AppUpdateState {
      // 必须按点击时的运行状态复核，不能信任界面上次读取的状态。
      refreshActivity();
      if (!controller.signal.aborted && state.phase === "ready" && !state.busy) {
        publish({ phase: "restarting", version: state.version });
        ports.quit();
      }
      return state;
    },
    restartRequested: () => state.phase === "restarting",
    stop(): void {
      controller.abort();
      clearTimeout(startup);
      clearInterval(periodic);
      clearInterval(activity);
    },
  };
}
