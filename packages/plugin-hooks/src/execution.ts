import { addAbortListener } from "node:events";
import type { HookDefinition } from "./config";
import type { HookConditionEvaluator } from "./condition";
import type { HookPermissionGate, HookPermit } from "./gate";
import { observedProcess, type ProcessCapture } from "./processProjection";
import type { HookRunInput, HookRunner, HookRunResult } from "./runner";
import { formatPermissionSkip } from "./wording";

export type GuardedHook = (
  hook: HookDefinition, input: HookRunInput, valid: HookPermit, capture?: ProcessCapture,
) => Promise<HookRunResult | string>;

/** 非协作式旧端口可能迟迟不返回。只停止等待，迟到的结果和异常都不会再启动命令。 */
async function untilCancelled<T>(signal: AbortSignal | undefined, pending: Promise<T>): Promise<T | undefined> {
  if (!signal) return pending;
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  const cancelled = new Promise<undefined>((resolve) => {
    subscription = addAbortListener(signal, () => resolve(undefined));
  });
  try {
    return await Promise.race([pending, cancelled]);
  } finally {
    subscription?.[Symbol.dispose]();
  }
}

export async function runAuthorizedHook(
  gate: HookPermissionGate, run: GuardedHook, hook: HookDefinition, input: HookRunInput,
  capture?: ProcessCapture,
): Promise<HookRunResult | string> {
  const { signal } = input;
  if (signal?.aborted) return formatPermissionSkip(hook, "hook cancelled");
  const permission = await untilCancelled(signal, gate.permit
    ? gate.permit(hook, signal)
    : gate.authorize(hook, signal));
  if (typeof permission === "string") return permission;
  const valid = () => !signal?.aborted && (permission === null || permission?.() === true);
  if (!valid()) return formatPermissionSkip(hook, "permission context changed");
  return run(hook, input, valid, capture);
}

export function guardedRunner(runner: HookRunner, evaluator?: HookConditionEvaluator): GuardedHook {
  return async (hook, input, valid, capture) => {
    if (hook.condition) {
      try {
        const decision = evaluator && await untilCancelled(
          input.signal, evaluator.evaluate({ condition: hook.condition, hook: input }),
        );
        if (!decision?.ok) return { ok: true, output: "", skipped: true };
      } catch {
        return { ok: true, output: "", skipped: true };
      }
    }

    // 结束批次的独立信号只撤回尚未启动的命令，已启动的进程仍由自己的截止时间约束。
    const runInput = hook.event === "sessionStop" ? { cwd: input.cwd } : input;
    if (!valid()) return formatPermissionSkip(hook, "permission context changed");
    try {
      const invoke = runner.runHook;
      const observe = observedProcess.get(invoke);
      if (observe) {
        // 内置运行器接管信号并等待子进程释放。旧端口不一定支持中止，不能让迟到结果生效。
        return await (capture ? observe(hook, runInput, capture) : invoke.call(runner, hook, runInput));
      }
      const result = await untilCancelled(runInput.signal, invoke.call(runner, hook, runInput));
      return result ?? { ok: false, output: "", aborted: true };
    } catch (error) {
      return { ok: false, output: error instanceof Error ? error.message : String(error) };
    }
  };
}
