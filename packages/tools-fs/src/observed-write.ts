import type { FileWrite, FinishWrite, FsPluginConfig } from "./config";
import { writeChecked } from "./checked-file";
import type { FileTarget } from "./path-binding";

/** 捕获与写入分离。观察端不得改变目标、重复执行写入或遮蔽原始错误。 */
export async function writeObserved(
  input: FileWrite, observe: FsPluginConfig["observeWrite"], target: FileTarget, signal: AbortSignal,
): Promise<void> {
  const { content } = input;
  signal.throwIfAborted();
  let finish: FinishWrite | void;
  try {
    finish = await observe?.(input);
  } catch {
    finish = undefined;
  }
  let written = false;
  try {
    await writeChecked(target, content, signal);
    written = true;
  } finally {
    try {
      await finish?.(written);
    } catch {
      // 观察结果可能包含敏感内容，不进入日志或工具消息。
    }
  }
}
