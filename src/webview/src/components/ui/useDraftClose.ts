import { useLayoutEffect, useRef } from "react";
import type { AutomationApi } from "../../../../shared/automationIpc";
import { hasBridge } from "../../lib/ipc";

type Request = (proceed: () => void) => void;
type Client = Pick<AutomationApi, "watchAutomationDraft" | "onAutomationCloseRequested" | "confirmAutomationClose">;
interface Guard { layer: number; request: Request }
interface Group { guards: Set<Guard>; dispose: () => void }

const groups = new WeakMap<Client, Group>();

/** 窗口已有一个确认通道。按浮层由外至内询问，每一层只在用户同意后才继续。 */
function listen(client: Client): Group {
  const guards = new Set<Guard>();
  const dispose = client.onAutomationCloseRequested(id => {
    const stack = [...guards].sort((a, b) => b.layer - a.layer);
    const next = (index: number) => {
      if (groups.get(client)?.guards !== guards) return;
      // 请求等待期间出现了新的编辑器，或旧的确认已经被卸载，均要求重新发起。
      if ([...guards].some(guard => !stack.includes(guard))) return;
      const guard = stack[index];
      if (!guard) {
        void client.confirmAutomationClose(id).catch(() => undefined);
        return;
      }
      if (!guards.has(guard)) return;
      let answered = false;
      guard.request(() => {
        if (answered || !guards.has(guard)) return;
        answered = true;
        next(index + 1);
      });
    };
    next(0);
  });
  void client.watchAutomationDraft(true).catch(() => undefined);
  return { guards, dispose };
}

export function useDraftClose(active: boolean, request: Request, layer: number) {
  const callback = useRef(request);
  useLayoutEffect(() => { callback.current = request; }, [request]);
  useLayoutEffect(() => {
    if (!active || !hasBridge()) return;
    const client = window.innocencecode;
    if (typeof client.onAutomationCloseRequested !== "function") return;
    const group = groups.get(client) ?? listen(client);
    const guard: Guard = { layer, request: (proceed) => callback.current(proceed) };
    group.guards.add(guard);
    groups.set(client, group);
    return () => {
      group.guards.delete(guard);
      if (group.guards.size) return;
      group.dispose();
      groups.delete(client);
      void client.watchAutomationDraft(false).catch(() => undefined);
    };
  }, [active, layer]);
}
