import { useEffect, useRef } from "react";
import type { AppUpdateState } from "../../../../shared/appUpdateIpc";
import type { AppUpdateController } from "../../state/useAppUpdates";
import { Switch } from "../ui/Switch";
import { SettingsRow } from "./rows";

type Translate = (key: string) => string;

function updateDescription(t: Translate, state: AppUpdateState | undefined, version: string) {
  switch (state?.phase) {
    case "unsupported": return t("settings.update.unsupported");
    case "idle": return t("settings.update.version").replace("{version}", version);
    case "checking": return t("settings.update.checking");
    case "current": return t("settings.update.current").replace("{version}", version);
    case "available": return t("settings.update.available").replace("{version}", state.version);
    case "downloading": return t("settings.update.downloading");
    case "ready": return state.busy ? t("settings.update.busy") : t("settings.update.ready").replace("{version}", state.version);
    case "restarting": return t("settings.update.restarting");
    case "failed":
      if (state.action === "install") return t("settings.update.installFailed");
      return t(state.action === "download" ? "settings.update.downloadFailed" : "settings.update.checkFailed");
    default: return t("settings.update.loading");
  }
}

export function AppUpdateRows({ t, updates, version, autoDownload, onAutoDownload }: {
  t: Translate;
  updates?: AppUpdateController;
  version?: string;
  autoDownload: boolean;
  onAutoDownload: (next: boolean) => void;
}) {
  const region = useRef<HTMLDivElement>(null);
  const focusRequested = updates?.focusRequested;
  const requestFocus = updates?.requestFocus;
  useEffect(() => {
    if (!focusRequested) return;
    // 等菜单关闭时的焦点恢复完成后，再定位到更新区。
    const frame = requestAnimationFrame(() => {
      region.current?.focus({ preventScroll: true });
      region.current?.scrollIntoView?.({ block: "center" });
      requestFocus?.(false);
    });
    return () => cancelAnimationFrame(frame);
  }, [focusRequested, requestFocus]);

  const state = updates ? updates.state : { phase: "unsupported" as const };
  const phase = state?.phase;
  const unavailable = !phase || phase === "unsupported";
  const disabled = unavailable || phase === "checking" || phase === "downloading" || phase === "restarting"
    || (state?.phase === "ready" && state.busy);
  const action = phase === "available" || phase === "downloading" ? "settings.update.download"
    : phase === "ready" || phase === "restarting" ? "settings.update.install"
    : phase === "failed" ? "settings.update.retry" : "titlebar.appMenu.checkUpdates";

  return (
    <div ref={region} tabIndex={-1} role="region" aria-label={t("settings.update.title")}
      className="divide-y divide-(--color-hairline) rounded-(--radius-pop) border border-(--color-border) bg-(--color-raised) focus-visible:outline-2 focus-visible:outline-(--color-accent)">
      <SettingsRow title={t("settings.update.title")} stackOnNarrow desc={
        <span role={phase === "failed" ? "alert" : "status"} className="wrap-anywhere">
          {updateDescription(t, state, version ?? "—")}
        </span>
      }>
        <button type="button" disabled={disabled} onClick={() => void updates?.actOnUpdate()}
          className="flex h-8 shrink-0 items-center justify-center rounded-(--radius-control-sm) border border-(--color-border) bg-(--color-surface) px-2.5 text-(--color-muted) enabled:hover:bg-(--color-hover) enabled:hover:text-(--color-foreground) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:cursor-not-allowed disabled:opacity-45">
          {t(action)}
        </button>
      </SettingsRow>
      <SettingsRow title={t("settings.general.previewUpdates")} desc={t("settings.general.previewUpdates.desc")}>
        <Switch checked={false} disabled label={t("settings.general.previewUpdates")} onChange={() => {}} />
      </SettingsRow>
      <SettingsRow title={t("settings.general.autoUpdates")} desc={t("settings.general.autoUpdates.desc")}>
        <Switch checked={!unavailable && autoDownload} disabled={unavailable || phase === "restarting"}
          label={t("settings.general.autoUpdates")} onChange={onAutoDownload} />
      </SettingsRow>
    </div>
  );
}
