import type { SubagentLifecycleEvent } from "../../../shared/ipc";
import { validToolId } from "../../../shared/toolIdentity";
import { liveLegacyPairs, uniquePairs } from "../../../shared/toolPairing";

export type SubagentRunTool = NonNullable<SubagentLifecycleEvent["tool"]> & { at: number };
export type SubagentRunToolRow = Omit<SubagentRunTool, "phase"> & { done: boolean };

/** 分区里的原始位置。歧义回执一旦确定独立展示，缩小到单个工具段也不能重新配对。 */
export interface RunToolItem {
  index: number;
  tool: SubagentRunTool;
  result?: SubagentRunTool;
  uncertain?: boolean;
}

type ChunkTool = SubagentRunTool & { standalone?: boolean };

/** 子轨迹没有独立的模型调用号。实况和回放都只能按实例号，或仅有一次未决
 *  的无号旧调用关联。用出现位置区分事件，即使两个条目引用了同一个对象。 */
export function indexRunTools(tools: readonly ChunkTool[]): (RunToolItem | undefined)[] {
  const keyed = uniquePairs<number>();
  const legacy = liveLegacyPairs<number>();
  const open = new Map<number, { result?: number }>();
  const seen = new Set<string>();
  const conflicts = new Set<string>();
  const arrivals = new Set<string>();
  const items: (RunToolItem | undefined)[] = [];
  tools.forEach((tool, index) => {
    const { name, invocationId, phase } = tool;
    const item: RunToolItem = { index, tool };
    items.push(item);
    const old = invocationId === undefined;
    const key = old ? name : invocationId;
    if (tool.standalone || !validToolId(key) || !validToolId(name)) {
      item.uncertain = true;
      return;
    }
    const slots = old ? legacy : keyed;
    if (phase === "call") {
      const pair = {};
      slots.open(key, pair);
      open.set(index, pair);
      if (!old && seen.has(key)) conflicts.add(key);
      if (!old) seen.add(key);
    } else {
      slots.close(key, index);
      if (!old && seen.has(key)) arrivals.add(key);
    }
  });
  // 重号可能在一次看似成功的配对后才出现，整段核完再移动回执。
  for (const [index, pair] of open) {
    const item = items[index]!;
    const id = item.tool.invocationId;
    if (pair.result !== undefined && tools[pair.result]!.name === item.tool.name) {
      item.result = tools[pair.result];
      items[pair.result] = undefined;
    } else if (!id || conflicts.has(id) || arrivals.has(id)) {
      item.uncertain = true;
    }
  }
  return items;
}

export function runToolRow({ tool, result }: RunToolItem): SubagentRunToolRow {
  const { name, at, invocationId } = tool;
  const call = tool.phase === "call";
  const row: SubagentRunToolRow = { name, done: !call || !!result, at };
  if (call) {
    if (validToolId(invocationId)) row.invocationId = invocationId;
    if (tool.title) row.title = tool.title;
    if (tool.args) row.args = tool.args;
  }
  const receipt = call ? result : tool;
  if (!receipt) return row;
  if (receipt.isError || receipt.outcome || result) row.isError = receipt.isError;
  if (receipt.outcome) row.outcome = receipt.outcome;
  if (receipt.result !== undefined) row.result = receipt.result;
  if (receipt.previewRef && !receipt.isError) row.previewRef = receipt.previewRef;
  if (result?.precheck && row.invocationId) {
    row.precheck = result.precheck;
    if (result.precheck.decision === "ask" && result.permissionSource) row.permissionSource = result.permissionSource;
  }
  return row;
}

export function pairedRunTools(tools: readonly SubagentRunTool[]): SubagentRunToolRow[] {
  return indexRunTools(tools).flatMap(item => item ? [runToolRow(item)] : []);
}
