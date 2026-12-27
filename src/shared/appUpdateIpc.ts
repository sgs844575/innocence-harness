export const appUpdateChannels = {
  get: "app-update:get",
  check: "app-update:check",
  download: "app-update:download",
  install: "app-update:install",
  changed: "app-update:changed",
} as const;

export type AppUpdateState =
  | { phase: "unsupported" | "idle" | "checking" | "current" }
  | { phase: "available" | "downloading" | "restarting"; version: string }
  | { phase: "ready"; version: string; busy: boolean }
  | { phase: "failed"; action: "check" | "download" | "install" };

export interface AppUpdateApi {
  getAppUpdate(): Promise<AppUpdateState>;
  checkAppUpdate(): Promise<AppUpdateState>;
  downloadAppUpdate(): Promise<AppUpdateState>;
  installAppUpdate(): Promise<AppUpdateState>;
  onAppUpdate(cb: (state: AppUpdateState) => void): () => void;
}
