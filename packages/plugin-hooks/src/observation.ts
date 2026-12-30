import type { HookDefinition } from "./config";
import { runAuthorizedHook, type GuardedHook } from "./execution";
import type { HookPermissionGate } from "./gate";
import type { HookRunFeedback, HookRunHandle, HookRunObserver, HookRunOutput, HookRunStatus } from "./history";
import { commandInfo, hiddenOutput, projectHookOutput, publicIdentifier } from "./projection";
import type { HookRunInput, HookRunResult } from "./runner";

export type Feedback = (value: HookRunFeedback) => void;
type Result = HookRunResult | string;
export interface Attempt {
  result: Result;
  feedback?: Feedback;
}

interface Metadata {
  childId?: string;
  original?: string;
}
export type AttemptRunner = (hook: HookDefinition, input: HookRunInput, metadata?: Metadata) => Promise<Attempt>;

/** 宿主观测或写入回执不可反过来改变授权、执行及模型反馈。 */
export function safely(action: () => unknown): void {
  try {
    const returned = action();
    if (returned && typeof returned === "object") void Promise.resolve(returned).catch(() => {});
  } catch { /* 记录不可用不影响命令。 */ }
}

function open(observer: HookRunObserver | undefined, hook: HookDefinition, input: HookRunInput, child?: string) {
  if (!observer) return;
  try {
    const tool = publicIdentifier(input.toolName);
    const childId = publicIdentifier(child);
    const handle = observer.open({ event: hook.event, ...commandInfo(hook), ...(tool && { tool }), ...(childId && { childId }) });
    if (handle instanceof Promise) { void handle.catch(() => {}); return; }
    return handle;
  } catch { return; }
}

// 在进程层裁剪、拼入异常和退出码之前生成安全副本。生命周期端口永远收不到原始值。
function captureProcess(hook: HookDefinition, input: HookRunInput, handle: HookRunHandle, original?: string) {
  let output: HookRunOutput | undefined;
  let normal = false;
  let started = false;
  return {
    original,
    didStart: () => started,
    receive(safe: HookRunOutput, success: boolean) {
      normal = success;
      output = safe;
    },
    started() {
      if (started) return;
      started = true;
      safely(() => handle.started());
    },
    summary(result: Result, status: HookRunStatus) {
      if (typeof result === "string" || status === "condition" || status === "launch") return {};
      if (!output && result.output) {
        if (result.output.endsWith("[hook output truncated]")) output = hiddenOutput(true);
        else if (status === "ok" || status === "nonzero" || status === "blocked")
          output = projectHookOutput(result.output, hook, { ...input, original, env: process.env });
        else output = hiddenOutput();
      }
      const code = status === "ok" && (normal || result.exitCode === 0) ? 0
        : explicitExit(result) ? result.exitCode : undefined;
      return {
        ...(code !== undefined && { exitCode: code }),
        ...(output && (output.text || output.hidden || output.truncated) && { output }),
      };
    },
  };
}

export function explicitExit(result: HookRunResult): result is HookRunResult & { exitCode: number } {
  return !result.ok && !result.skipped && !result.timedOut && !result.aborted
    && Number.isSafeInteger(result.exitCode) && result.exitCode !== 0;
}

function classify(hook: HookDefinition, result: Result, started: boolean, signal?: AbortSignal): HookRunStatus {
  if (typeof result === "string") return signal?.aborted ? "cancelled" : "denied";
  if (result.timedOut) return "timeout";
  if (result.aborted) return "cancelled";
  if (result.skipped) return signal?.aborted ? "cancelled" : "condition";
  if (result.ok) return "ok";
  if (explicitExit(result)) return hook.event === "preToolCall" ? "blocked" : "nonzero";
  return started ? "failed" : "launch";
}

function initialFeedback(hook: HookDefinition, result: Result): HookRunFeedback {
  if (hook.event === "sessionStop") return "noFeed";
  if (typeof result !== "string" && result.ok && (hook.event === "preToolCall" || !result.output.trim())) return "none";
  return "unreported";
}

// 等待队列只携带回执函数，不闭包保留命令、输入或执行结果。
function receipt(handle: HookRunHandle): Feedback {
  return value => safely(() => handle.feedback(value));
}

export function attemptRunner(
  gate: HookPermissionGate, guarded: GuardedHook, observer?: HookRunObserver,
): AttemptRunner {
  return async (hook, input, metadata) => {
    const handle = input.signal?.aborted ? undefined : open(observer, hook, input, metadata?.childId);
    const capture = handle && captureProcess(hook, input, handle, metadata?.original);
    const result = await runAuthorizedHook(gate, guarded, hook, input, capture);
    if (!handle || !capture) return { result };
    const status = classify(hook, result, capture.didStart(), input.signal);
    const feedback = initialFeedback(hook, result);
    safely(() => handle.finish({ status, feedback, ...capture.summary(result, status) }));
    return { result, ...(feedback === "unreported" && { feedback: receipt(handle) }) };
  };
}
