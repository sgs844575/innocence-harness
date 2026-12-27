import { vi } from "vitest";

/** 只隔离测试涉及的代理变量，测试结束由调用方恢复。 */
export function clearProxyEnv(): void {
  for (const key of Object.keys(process.env)) {
    if (/^(https?|all)_proxy$/i.test(key)) vi.stubEnv(key, undefined);
  }
}
