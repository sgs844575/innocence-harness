import { addAbortListener } from "node:events";

export function abortError(): Error {
  const error = new Error("Permission request aborted");
  error.name = "AbortError";
  return error;
}

/** 单次判定独立撤回，外部停止只向下传递。静态调用方仍向询问端传原始信号。 */
export class PermissionCheck {
  private readonly local = new AbortController();
  private readonly subscription?: ReturnType<typeof addAbortListener>;
  readonly signal?: AbortSignal;

  constructor(run: AbortSignal | undefined, liveSettings: boolean) {
    if (run?.aborted) throw abortError();
    this.signal = liveSettings ? this.local.signal : run;
    if (run) this.subscription = addAbortListener(run, this.cancel);
  }

  readonly cancel = () => this.local.abort();

  release(): void {
    this.subscription?.[Symbol.dispose]();
  }

  get cancelled(): boolean {
    return this.local.signal.aborted;
  }

  ensureActive(): void {
    if (this.cancelled) throw abortError();
  }

  /** 回调可能不响应取消，或在返回前同步切换配置。无论哪种情况都处理迟到的拒绝。 */
  wait<T>(start: () => T | Promise<T>): Promise<T> {
    this.ensureActive();
    const pending = Promise.resolve(start());
    const signal = this.local.signal;
    if (signal.aborted) {
      void pending.catch(() => {});
      return Promise.reject(abortError());
    }
    return new Promise<T>((resolve, reject) => {
      const subscription = addAbortListener(signal, () => reject(abortError()));
      pending.then(
        (value) => {
          subscription[Symbol.dispose]();
          resolve(value);
        },
        (error) => {
          subscription[Symbol.dispose]();
          reject(error);
        },
      );
    });
  }
}
