import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { loadUiState, patchUiState } from "../../../state/uiState";
import type { ShellView } from "../../AppShell";
import type { LeaveGuard } from "../contracts";

/** 离开编辑器时，切页及其附带的选择、新建动作必须接受同一次确认。 */
export function useGuardedView() {
  const [view, show] = useState<ShellView>(() => loadUiState().shellView);
  const guardRef = useRef<LeaveGuard | null>(null);
  const waiting = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => waiting.current?.abort(), []);
  const setView = useCallback((next: ShellView, prepare?: () => void) => {
    waiting.current?.abort();
    function proceed() {
      prepare?.();
      show(next);
    }
    if (next !== "automation" && guardRef.current) guardRef.current(proceed);
    else proceed();
  }, []);
  // 分组新建时先等到真实会话可用。继续编辑或另行导航即放弃这次自动跳转。
  const openCreated = useCallback((create: () => Promise<() => void>, report: () => void) => {
    async function begin() {
      waiting.current?.abort();
      const controller = new AbortController();
      waiting.current = controller;
      const { signal } = controller;
      const cancel = () => controller.abort();
      window.addEventListener("pointerdown", cancel, { signal, capture: true });
      window.addEventListener("input", cancel, { signal, capture: true });
      window.addEventListener("keydown", (event) => { if (!event.repeat) cancel(); }, { signal, capture: true });
      try {
        const select = await create();
        if (!signal.aborted) {
          select();
          show("chat");
        }
      } catch {
        if (!signal.aborted) report();
      } finally {
        cancel();
        if (waiting.current === controller) waiting.current = null;
      }
    }
    if (guardRef.current) guardRef.current(() => void begin());
    else void begin();
  }, []);
  useEffect(() => {
    patchUiState({ shellView: view });
  }, [view]);
  return { view, setView, guardRef, openCreated };
}
