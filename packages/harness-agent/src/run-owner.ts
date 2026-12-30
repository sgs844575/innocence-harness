import type { SubagentRunRecord } from "./run-registry";
import type { SpawnerResumeInput, SpawnerRunInput } from "./spawner";

/** 驻留时仅保留已选名称、有效类型和归属，不借用可变目录或整份调用对象。 */
export interface RunOwner {
  parentSessionId: string;
  routeId?: string;
  taskId?: string;
  startedAt: number;
  agentType?: string;
  displayName?: string;
  description: string;
}

/** 展示时合并连续空白。核对时忽略排版差异，完整指令即使夹在摘要中也不能进入清单。 */
export function safeSubagentSummary(description: unknown, prompts: readonly unknown[]): string {
  if (typeof description !== "string") return "";
  const text = description.trim().replace(/\s+/gu, " ");
  if (!text) return "";
  const compact = text.replace(/ /g, "");
  for (const prompt of prompts) {
    if (typeof prompt !== "string") continue;
    const instruction = prompt.replace(/\s+/gu, "");
    if (instruction && compact.includes(instruction)) return "";
  }
  return text;
}

// 仅随运行及其驻留期保存指令引用。不能挂到会被复制到登记、清单或事件中的字段上。
const promptsByOwner = new WeakMap<RunOwner, string[]>();

export function taskSummary(input: Pick<SpawnerRunInput, "prompt" | "description">, owner: RunOwner) {
  const prompts = promptsByOwner.get(owner) ?? [];
  prompts.push(input.prompt);
  promptsByOwner.set(owner, prompts);
  return safeSubagentSummary(input.description ?? owner.description, prompts);
}

export function runOwner(input: SpawnerRunInput, startedAt: number): RunOwner {
  const scope = input.parentScope;
  const owner: RunOwner = {
    parentSessionId: scope?.sessionId ?? input.sessionId ?? "",
    ...(scope?.routeId && { routeId: scope.routeId }),
    ...(scope?.taskId && { taskId: scope.taskId }),
    startedAt,
    ...(input.agentType && { agentType: input.agentType }),
    ...(typeof input.displayName === "string" && input.displayName.trim() && { displayName: input.displayName.trim() }),
    description: "",
  };
  owner.description = taskSummary(input, owner);
  return owner;
}

export function canResume(owner: RunOwner, input: SpawnerResumeInput) {
  const scope = input.parentScope;
  const session = scope?.sessionId ?? input.sessionId ?? owner.parentSessionId;
  return session === owner.parentSessionId && (scope?.routeId || undefined) === owner.routeId &&
    (scope?.taskId || undefined) === owner.taskId;
}

/** 续跑保留同一运行的起点，只有这次调用拥有新的控制器。 */
export function bindRun(
  record: SubagentRunRecord, owner: RunOwner, invocationId: string | undefined, signal: AbortSignal,
) {
  record.signal = signal;
  Object.assign(record.info, owner);
  if (invocationId) record.info.parentInvocationId = invocationId;
  else delete record.info.parentInvocationId;
  delete record.info.finishedAt;
  delete record.info.final;
  delete record.info.error;
}
