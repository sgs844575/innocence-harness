import type { WebContents } from "electron";

const pending = new WeakMap<WebContents, Map<string, AbortController>>();

export function cancelGeneration(owner: WebContents, id: string) {
  pending.get(owner)?.get(id)?.abort();
}

/** 请求按主窗口与本次生成编号隔离。离开文档和渲染进程异常退出均中止模型请求。 */
export async function startGeneration<T>(owner: WebContents, id: string, generate: (signal: AbortSignal) => Promise<T>) {
  const active = pending.get(owner) ?? new Map<string, AbortController>();
  if (typeof id !== "string" || !id.trim() || id.length > 128 || active.has(id)) {
    throw new Error("Invalid automation draft request");
  }
  pending.set(owner, active);
  const controller = new AbortController();
  active.set(id, controller);
  const abort = () => controller.abort();
  const navigate = (event: { isMainFrame: boolean; isSameDocument: boolean }) => {
    if (event.isMainFrame && !event.isSameDocument) abort();
  };
  owner.once("destroyed", abort);
  owner.once("render-process-gone", abort);
  owner.on("did-start-navigation", navigate);
  try {
    // 即使模型解析阶段未返回，取消后也立即释放窗口资源，迟到结果不得返回编辑器。
    const { signal } = controller;
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const result = await Promise.race([generate(signal), cancelled]);
    signal.throwIfAborted();
    return result;
  } finally {
    active.delete(id);
    owner.off("destroyed", abort);
    owner.off("render-process-gone", abort);
    owner.off("did-start-navigation", navigate);
  }
}
