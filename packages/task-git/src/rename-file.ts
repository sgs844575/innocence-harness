import fs from "node:fs/promises";

const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 仅临时占用时重试。每次重试前重新核准目标。 */
export async function renameWithRetry(
  temp: string, target: string, checkTarget?: () => Promise<void>, confirm?: () => void,
): Promise<void> {
  let delay = 25;
  for (let attempt = 0; ; attempt++) {
    // 等待占用解除期间，工作区文件可能又被编辑。
    if (attempt > 0 && checkTarget) await checkTarget();
    confirm?.();
    try {
      await fs.rename(temp, target);
      return;
    } catch (error) {
      if (attempt >= 8 || !TRANSIENT_RENAME_CODES.has((error as NodeJS.ErrnoException).code ?? "")) {
        throw error;
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 400); // 25..400ms backoff, ~2s total window
    }
  }
}
