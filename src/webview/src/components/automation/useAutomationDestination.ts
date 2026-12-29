import { useLayoutEffect, useMemo, useState } from "react";
import type { AutomationTargetPreview } from "../../../../shared/automationIpc";
import { api, hasBridge } from "../../lib/ipc";
import type { AutomationTarget } from "../../state/automationTargets";

export function useAutomationDestination(target?: AutomationTarget) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ source: object; destination?: AutomationTargetPreview }>();
  const id = target?.value;
  const createdAt = target?.createdAt;
  // 同一编号被移除再出现或改换目录后，不能使用前一次选择时的回执。
  const source = useMemo(() => ({}), [id, createdAt, target?.generation, target?.path, attempt]);
  const needed = !!id && hasBridge() && typeof api.getAutomationTarget === "function";
  useLayoutEffect(() => {
    if (!needed || !id) return;
    let current = true;
    async function load(sessionId: string) {
      try {
        const fresh = await api.getAutomationTarget(sessionId);
        if (fresh?.sessionId === sessionId && fresh.createdAt === createdAt && fresh.workspaceId &&
            fresh.workspaceRoot && fresh.routeId && typeof fresh.taskId === "string") {
          if (current) setResult({ source, destination: fresh });
          return;
        }
      } catch { /* 不把会话路径或原始异常写入错误提示。 */ }
      if (current) setResult({ source });
    }
    void load(id);
    return () => { current = false; };
  }, [needed, id, createdAt, source]);
  const destination = needed && result?.source === source ? result.destination : undefined;
  const phase = !needed || destination ? "ready" as const :
    result?.source === source ? "failed" as const : "checking" as const;
  return { phase, destination, retry: () => setAttempt(n => n + 1) };
}
