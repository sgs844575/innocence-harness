import type { FileWrite, FinishWrite, FsPluginConfig } from "./config";
import { prepareParents, writeChecked } from "./checked-file";
import { verifyTarget, type FileTarget } from "./path-binding";
import { contentDigest, readContextKey, readSignature, type ReadFileRegistry } from "./read-state";
import { checkWrite, claimWrite } from "./write-guard";

/** 捕获与写入分离。观察端不得改变目标、重复执行写入或遮蔽原始错误。 */
export async function writeObserved(
  input: FileWrite, config: FsPluginConfig, target: FileTarget, signal: AbortSignal,
  registry?: ReadFileRegistry, digest?: string,
): Promise<void> {
  const { content, scope } = input;
  signal.throwIfAborted();
  const expected = checkWrite(config, registry, target, scope, digest);
  verifyTarget(target);
  const release = claimWrite(config, target, scope);
  let finish: FinishWrite | void = undefined;
  let written = false;
  try {
    const selected = input.source === "write" ? await prepareParents(target, signal) : target;
    signal.throwIfAborted();
    try {
      finish = await config.observeWrite?.(input);
    } catch {
      finish = undefined;
    }
    const updated = await writeChecked(selected, content, signal, expected);
    written = true;
    // 基准只认本次实际写入的字节及文件身份，不能重读路径后把他人的内容当成本次写入。
    registry?.record(target.physical, readSignature(updated, contentDigest(Buffer.from(content, "utf8"))),
      false, readContextKey(scope), true);
  } finally {
    try {
      await finish?.(written);
    } catch {
      // 观察结果可能包含敏感内容，不进入日志或工具消息。
    } finally {
      release();
    }
  }
}
