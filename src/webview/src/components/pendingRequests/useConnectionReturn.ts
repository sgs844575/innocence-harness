import { useLayoutEffect, useState } from "react";
import type { ConnectionTarget } from "../../../../shared/extensionConnectionsIpc";
import { isDockDrawer } from "../../state/shellLayout";

/** 只在用户从原请求返回时定位连接。正常打开设置仍从原配置页开始。 */
export function useConnectionReturn(
  active: boolean, open: () => void, showDock: (open: boolean) => void,
) {
  const [target, setTarget] = useState<ConnectionTarget>();
  useLayoutEffect(() => { if (!active) setTarget(undefined); }, [active]);
  return {
    target,
    back(entry: ConnectionTarget) {
      if (isDockDrawer(window.innerWidth)) showDock(false);
      setTarget(entry);
      open();
    },
  };
}
