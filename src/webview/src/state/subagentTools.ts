import type { SubagentLifecycleEvent } from "../../../shared/ipc";

export type SubagentRunTool = NonNullable<SubagentLifecycleEvent["tool"]> & { at: number };
export type SubagentRunToolRow = Omit<SubagentRunTool, "phase"> & { done: boolean };

/** 新事件按调用编号配对。旧档案只在双方都无编号时按名称就近匹配。 */
export function pairedRunTools(tools: readonly SubagentRunTool[]): SubagentRunToolRow[] {
  const rows: SubagentRunToolRow[] = [];
  const keyed = new Map<string, SubagentRunToolRow | null>();
  const legacy = new Map<string, SubagentRunToolRow[]>();
  for (const tool of tools) {
    const { name, invocationId, at } = tool;
    const hasKey = typeof invocationId === "string" && invocationId.length > 0 && invocationId.trim() === invocationId;
    if (tool.phase === "call") {
      const row: SubagentRunToolRow = {
        name, done: false, at,
        ...(hasKey ? { invocationId } : {}),
        ...(tool.title ? { title: tool.title } : {}),
        ...(tool.args ? { args: tool.args } : {}),
      };
      rows.push(row);
      if (hasKey) {
        // 重复编号无法唯一确定目标，不将回执交给其中任何一个。
        keyed.set(invocationId, keyed.has(invocationId) ? null : row);
      } else if (invocationId === undefined) {
        const stack = legacy.get(name) ?? [];
        stack.push(row);
        legacy.set(name, stack);
      }
      continue;
    }
    if (tool.phase !== "result") continue;
    const open = hasKey ? keyed.get(invocationId) : invocationId === undefined ? legacy.get(name)?.pop() : undefined;
    if (!open || open.done || open.name !== name) {
      // 保留孤立结果的历史展示，不根据结果自身猜测预审归属。
      rows.push({
        name, done: true, at,
        ...(tool.isError ? { isError: true } : {}),
        ...(tool.result ? { result: tool.result } : {}),
      });
      continue;
    }
    open.done = true;
    open.isError = tool.isError;
    if (tool.previewRef && !tool.isError) open.previewRef = tool.previewRef;
    if (tool.result) open.result = tool.result;
    if (hasKey && tool.precheck) {
      open.precheck = tool.precheck;
      if (tool.precheck.decision === "ask" && tool.permissionSource) open.permissionSource = tool.permissionSource;
    }
  }
  return rows;
}
