import { addAbortListener } from "node:events";
import { scopeKey } from "./ledger";
import type { BudgetPending, BudgetScope } from "./types";

export type Admission = BudgetPending | undefined | "wait";

export function cancelled() {
  const error = new Error("Cancelled");
  error.name = "AbortError";
  return error;
}

export class Admissions {
  private readonly waiting = new Map<() => void, string[]>();

  get busy(): boolean {
    return this.waiting.size > 0;
  }

  // 只唤醒有交集的请求，按原始排队顺序重读最新账本。关闭时唤醒全部。
  recheck(scopes?: BudgetScope[]): void {
    const changed = scopes && new Set(scopes.map(scopeKey));
    for (const [retry, keys] of [...this.waiting]) {
      if (!changed || keys.some(k => changed.has(k))) retry();
    }
  }

  begin(scopes: BudgetScope[], attempt: () => Admission, signal?: AbortSignal): Promise<BudgetPending | undefined> {
    return new Promise((resolve, reject) => {
      let listener: ReturnType<typeof addAbortListener> | undefined;
      let running = false;
      const abort = () => {
        this.waiting.delete(retry);
        listener?.[Symbol.dispose]();
        reject(cancelled());
      };
      const retry = () => {
        if (running || !this.waiting.has(retry)) return;
        running = true;
        listener?.[Symbol.dispose]();
        try {
          if (signal?.aborted) return abort();
          const result = attempt();
          if (result !== "wait") {
            this.waiting.delete(retry);
            return resolve(result);
          }
          if (signal?.aborted) return abort();
          if (signal) listener = addAbortListener(signal, abort);
        } catch (error) {
          this.waiting.delete(retry);
          reject(error);
        } finally {
          running = false;
        }
      };
      this.waiting.set(retry, scopes.map(scopeKey));
      retry();
    });
  }
}
