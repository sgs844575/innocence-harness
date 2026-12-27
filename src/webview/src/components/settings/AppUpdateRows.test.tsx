// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppUpdateApi, AppUpdateState } from "../../../../shared/appUpdateIpc";
import type { HarnessSettings } from "../../../../shared/ipc";
import { createT } from "../../lib/i18n";
import { useAppUpdates } from "../../state/useAppUpdates";
import { AppMenu } from "../AppMenu";
import { SettingsView } from "../SettingsView";

afterEach(cleanup);
const t = createT("en-US");
const version = "0.1.17";
const available: AppUpdateState = { phase: "available", version };
const ready: AppUpdateState = { phase: "ready", version, busy: false };
const settings = { profiles: [], previewUpdates: true, autoDownloadUpdates: false } as unknown as HarnessSettings;

function setup(initial: AppUpdateState = { phase: "idle" }, show = true) {
  let emit!: (state: AppUpdateState) => void;
  const dispose = vi.fn();
  const bridge = {
    getAppUpdate: vi.fn<AppUpdateApi["getAppUpdate"]>().mockResolvedValue(initial),
    checkAppUpdate: vi.fn<AppUpdateApi["checkAppUpdate"]>().mockResolvedValue(available),
    downloadAppUpdate: vi.fn<AppUpdateApi["downloadAppUpdate"]>().mockResolvedValue(ready),
    installAppUpdate: vi.fn<AppUpdateApi["installAppUpdate"]>().mockResolvedValue({ phase: "restarting", version }),
    onAppUpdate: vi.fn<AppUpdateApi["onAppUpdate"]>((callback) => {
      emit = callback;
      return dispose;
    }),
  };
  const patch = vi.fn();

  function Host() {
    const [open, setOpen] = useState(show);
    const updates = useAppUpdates(bridge, () => setOpen(true));
    return (
      <>
        <AppMenu t={t} workspaceRoot="" onNewTask={() => {}} onOpenWorkspace={() => {}}
          onError={() => {}} onCheckUpdates={updates?.openFromMenu} />
        {open && <SettingsView t={t} appInfo={{ version: "0.1.16", platform: "win32", locale: "en-US" }}
          section="general" settings={settings} onPatchSettings={patch} onSetTheme={() => {}} updates={updates} />}
      </>
    );
  }
  return { Host, push: (next: AppUpdateState) => act(() => emit(next)), patch, bridge, dispose };
}

const button = (name: string) => screen.getByRole("button", { name });
const fromMenu = () => {
  fireEvent.pointerDown(button(t("titlebar.appMenu.open")), { button: 0, ctrlKey: false });
  fireEvent.click(screen.getByRole("menuitem", { name: "Check for updates" }));
};

describe("应用更新", () => {
  it("仅写入自动下载偏好，检查、下载、重启分步触发，任务运行时禁止重启", async () => {
    const { Host, patch, bridge, push, dispose } = setup();
    const view = render(<Host />);
    expect(await screen.findByText("Current version 0.1.16")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Preview updates" })).toBeDisabled();
    const toggle = screen.getByRole("switch", { name: "Download updates automatically" });
    expect(toggle).toHaveAttribute("aria-checked", "false");
    fireEvent.click(toggle);
    expect(patch).toHaveBeenCalledWith({ autoDownloadUpdates: true });
    expect(bridge.checkAppUpdate).not.toHaveBeenCalled();

    fireEvent.click(button("Check for updates"));
    expect(await screen.findByText("Version 0.1.17 is available.")).toBeTruthy();
    expect(bridge.downloadAppUpdate).not.toHaveBeenCalled();
    fireEvent.click(button("Download"));
    expect(await screen.findByText("Version 0.1.17 is ready. Restart the app to install it.")).toBeTruthy();
    push({ phase: "ready", version, busy: true });
    expect(button("Restart and install")).toBeDisabled();
    expect(screen.getByText("Update downloaded. Wait for active tasks to finish before restarting.")).toBeTruthy();
    fireEvent.click(button("Restart and install"));
    expect(bridge.installAppUpdate).not.toHaveBeenCalled();
    push(ready);
    await act(async () => fireEvent.click(button("Restart and install")));
    expect(bridge.installAppUpdate).toHaveBeenCalledOnce();
    expect(button("Restart and install")).toBeDisabled();
    view.unmount();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("忽略过期初始化与请求回执，检查过程中阻止再次点击", async () => {
    const { bridge, Host, push } = setup();
    let finish!: (value: AppUpdateState) => void;
    let checked!: (value: AppUpdateState) => void;
    bridge.getAppUpdate.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    bridge.checkAppUpdate.mockReturnValue(new Promise((resolve) => { checked = resolve; }));
    render(<Host />);
    push({ phase: "idle" });
    fireEvent.click(button("Check for updates"));
    expect(button("Check for updates")).toBeDisabled();
    fireEvent.click(button("Check for updates"));
    expect(bridge.checkAppUpdate).toHaveBeenCalledOnce();
    push({ phase: "downloading", version });
    await act(() => {
      finish({ phase: "idle" });
      checked(available);
    });
    expect(screen.getByText("Downloading…")).toBeTruthy();
    expect(button("Download")).toBeDisabled();
  });

  it("下载失败仅展示本地化错误，重试重新检查", async () => {
    const { Host, bridge } = setup(available);
    bridge.downloadAppUpdate.mockRejectedValue(new Error("private-host-detail"));
    bridge.checkAppUpdate.mockResolvedValue({ phase: "current" });
    render(<Host />);
    fireEvent.click(await screen.findByRole("button", { name: "Download" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not download the update. Try again.");
    expect(alert).not.toHaveTextContent("private-host-detail");
    fireEvent.click(button("Retry"));
    expect(await screen.findByText("Version 0.1.16 is up to date.")).toBeTruthy();
    expect(bridge.checkAppUpdate).toHaveBeenCalledOnce();
    expect(bridge.downloadAppUpdate).toHaveBeenCalledOnce();
  });

  it("启动时菜单先于初始快照，确认支持检查后只检查一次", async () => {
    const { Host, bridge } = setup({ phase: "idle" }, false);
    let finish!: (state: AppUpdateState) => void;
    bridge.getAppUpdate.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    render(<Host />);
    fromMenu();
    expect(bridge.checkAppUpdate).not.toHaveBeenCalled();
    await act(() => finish({ phase: "idle" }));
    await waitFor(() => expect(bridge.checkAppUpdate).toHaveBeenCalledOnce());
    expect(bridge.downloadAppUpdate).not.toHaveBeenCalled();
  });

  it("重启失败显示专用错误，重试仅重新检查", async () => {
    const { Host, bridge } = setup(ready);
    bridge.installAppUpdate.mockRejectedValue(new Error("private-host-detail"));
    render(<Host />);
    fireEvent.click(await screen.findByRole("button", { name: "Restart and install" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not restart the app to install the update. Try again.");
    await act(async () => { fireEvent.click(button("Retry")); });
    expect(bridge.checkAppUpdate).toHaveBeenCalledOnce();
    expect(bridge.installAppUpdate).toHaveBeenCalledOnce();
  });

  it.each([
    [{ phase: "idle" }, 1],
    [{ phase: "unsupported" }, 0],
    [available, 0],
    [ready, 0],
  ] as const)("菜单定位到设置更新区，不能代替下载和重启授权 %s", async (initial, count) => {
    const { Host, bridge } = setup(initial, false);
    await act(async () => { render(<Host />); });
    fromMenu();
    const section = await screen.findByRole("region", { name: "App updates" });
    await waitFor(() => expect(section).toHaveFocus());
    expect(bridge.checkAppUpdate).toHaveBeenCalledTimes(count);
    expect(bridge.downloadAppUpdate).not.toHaveBeenCalled();
    expect(bridge.installAppUpdate).not.toHaveBeenCalled();
  });
});
