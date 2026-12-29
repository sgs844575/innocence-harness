import { useLayoutEffect } from "react";
import { api, hasBridge } from "../../../lib/ipc";
import type { AutomationGuardRef } from "../contracts";

/** 关闭窗口、托盘退出及普通切页使用同一个编辑器确认。未提交内容留在当前窗口。 */
export function useAutomationClose(active: boolean, guardRef?: AutomationGuardRef) {
  useLayoutEffect(() => {
    if (!active || !guardRef || !hasBridge() || !api.onAutomationCloseRequested) return;
    const off = api.onAutomationCloseRequested((id) => {
      guardRef.current?.(() => { void api.confirmAutomationClose(id).catch(() => undefined); });
    });
    void api.watchAutomationDraft(true).catch(() => undefined);
    return () => {
      off();
      void api.watchAutomationDraft(false).catch(() => undefined);
    };
  }, [active, guardRef]);
}
