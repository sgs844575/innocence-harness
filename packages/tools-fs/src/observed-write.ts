import fs from "node:fs/promises";
import type { FileWrite, FinishWrite, FsPluginConfig } from "./config";

/** 捕获与写入分离。观察端不得改变目标、重复执行写入或遮蔽原始错误。 */
export async function writeObserved(input: FileWrite, observe: FsPluginConfig["observeWrite"]): Promise<void> {
  const { target, content } = input;
  let finish: FinishWrite | void;
  try {
    finish = await observe?.(input);
  } catch {
    finish = undefined;
  }
  let written = false;
  try {
    await fs.writeFile(target, content, "utf8");
    written = true;
  } finally {
    try {
      await finish?.(written);
    } catch {
      // 观察结果可能包含敏感内容，不进入日志或工具消息。
    }
  }
}
