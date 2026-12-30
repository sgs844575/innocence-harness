import { useDraftClose } from "../../ui/useDraftClose";
import type { AutomationGuardRef } from "../contracts";

/** 关闭窗口、托盘退出及普通切页使用同一个编辑器确认。未提交内容留在当前窗口。 */
export function useAutomationClose(active: boolean, guardRef?: AutomationGuardRef) {
  useDraftClose(active && !!guardRef, (proceed) => guardRef?.current?.(proceed), 0);
}
