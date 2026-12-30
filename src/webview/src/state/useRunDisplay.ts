import { useEffect, useMemo, useReducer } from "react";
import type { HarnessSettings } from "../../../shared/ipc";
import { streamDisplayFromSettings } from "../components/chat/toolGrouping";
import type { PermissionRequestLifecycle } from "./permissionRequestLifecycle";

/** 辅助会话的原卡可能在隐藏的标签内更新。只订阅当前子轨迹所属会话。 */
export function useRunDisplay(
  settings: HarnessSettings | null | undefined,
  selected: { parentSessionId: string; childId: string } | null,
  lifecycle: PermissionRequestLifecycle,
) {
  const parent = selected?.parentSessionId;
  const [revision, refresh] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (!parent) return;
    const update = (id: string) => {
      if (id === parent) refresh();
    };
    const permissions = lifecycle.subscribeRequests(update);
    const questions = lifecycle.childQuestions.subscribe(update);
    refresh();
    return () => { permissions(); questions(); };
  }, [parent, lifecycle]);
  const childId = selected?.childId;
  return useMemo(() => streamDisplayFromSettings(settings, parent && childId ? {
    sessionId: parent, childId, permissions: lifecycle.requests(parent),
    question: lifecycle.childQuestions.forSession(parent),
  } : undefined), [settings, parent, childId, revision, lifecycle]);
}
