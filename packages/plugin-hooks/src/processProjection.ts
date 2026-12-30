import type { HookDefinition } from "./config";
import type { HookRunOutput } from "./history";
import { hiddenOutput, projectHookOutput } from "./projection";
import type { HookRunInput, HookRunner, HookRunResult } from "./runner";

/** 只按运行入口本身关联观察端口，替代或包装运行器时不绕过该实现。 */
export const observedProcess = new WeakMap<HookRunner["runHook"], (
  hook: HookDefinition, input: HookRunInput, capture: ProcessCapture,
) => Promise<HookRunResult>>();

export interface ProcessCapture {
  readonly original?: string;
  started(): void;
  receive(output: HookRunOutput, normal: boolean): void;
}

export function projectProcess(
  capture: ProcessCapture, hook: HookDefinition, input: HookRunInput, env: NodeJS.ProcessEnv,
  text: string, complete: boolean, normal: boolean,
) {
  let output: HookRunOutput;
  try {
    output = complete
      ? projectHookOutput(text, hook, { cwd: input.cwd, inputPreview: input.inputPreview, original: capture.original, env })
      : hiddenOutput();
  } catch { output = hiddenOutput(); }
  capture.receive(output, normal);
}
