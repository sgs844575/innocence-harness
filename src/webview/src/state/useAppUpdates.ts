import { useCallback, useEffect, useRef, useState } from "react";
import type { AppUpdateApi, AppUpdateState } from "../../../shared/appUpdateIpc";

export function useAppUpdates(bridge: AppUpdateApi | undefined, openSettings: () => void) {
  const [state, setState] = useState<AppUpdateState>();
  const revision = useRef(0);
  const [focusRequested, requestFocus] = useState(false);
  const [menuCheck, requestMenuCheck] = useState(false);

  // 主进程推送优先于之前发出的查询或命令回执。窗口卸载时同步作废所有未返回的请求。
  useEffect(() => {
    if (!bridge) return;
    const current = ++revision.current;
    const unsubscribe = bridge.onAppUpdate((next) => {
      revision.current++;
      setState(next);
    });
    void bridge.getAppUpdate().then((snapshot) => {
      if (current === revision.current) setState(snapshot);
    }).catch(() => {
      if (current === revision.current) setState({ phase: "failed", action: "check" });
    });
    return () => {
      revision.current++;
      unsubscribe();
    };
  }, [bridge]);

  const actOnUpdate = useCallback(async () => {
    if (!bridge || !state) return;
    let action: () => Promise<AppUpdateState>;
    switch (state.phase) {
      case "idle":
      case "current":
      case "failed":
        setState({ phase: "checking" });
        action = () => bridge.checkAppUpdate();
        break;
      case "available":
        setState({ phase: "downloading", version: state.version });
        action = () => bridge.downloadAppUpdate();
        break;
      case "ready":
        if (state.busy) return;
        setState({ phase: "restarting", version: state.version });
        action = () => bridge.installAppUpdate();
        break;
      default:
        return;
    }
    const current = ++revision.current;
    try {
      const result = await action();
      if (current === revision.current) setState(result);
    } catch {
      const failed = state.phase === "available" ? "download" : state.phase === "ready" ? "install" : "check";
      if (current === revision.current) setState({ phase: "failed", action: failed });
    }
  }, [bridge, state]);

  // 先读到状态，再决定是否检查。菜单不能代替用户点击下载或重启。
  useEffect(() => {
    if (!menuCheck || !state) return;
    requestMenuCheck(false);
    if (state.phase === "idle" || state.phase === "current" || state.phase === "failed") void actOnUpdate();
  }, [menuCheck, state, actOnUpdate]);

  if (!bridge) return undefined;

  function openFromMenu() {
    openSettings();
    requestFocus(true);
    requestMenuCheck(true);
  }

  return { state, actOnUpdate, openFromMenu, focusRequested, requestFocus };
}

export type AppUpdateController = ReturnType<typeof useAppUpdates>;
