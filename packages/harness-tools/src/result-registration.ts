import type { ToolResult } from "./tool";
import type { ToolExecutionInvocation, ToolExecutionMiddleware } from "./tool-execution";

type Register = NonNullable<ToolExecutionInvocation["onResultAppended"]>;

interface Receipt {
  expected: string;
  ack: () => void;
}

/** 每次 next 单独登记。工具执行器只向账本移交，自己从不确认入账。 */
export class ResultRegistration {
  private own?: Receipt[] = [];
  private active?: Set<ResultRegistration>;
  private calls = 0;
  private single?: Receipt[];
  private byResult?: WeakMap<ToolResult, Receipt[] | null>;

  // 外部即使留存登记函数，层结束后也不再持有正文、回执或会话。
  private readonly register: Register = (expected, ack) => {
    if (typeof expected === "string" && expected && typeof ack === "function") {
      this.own?.push({ expected, ack });
    }
  };

  async invoke(
    middleware: ToolExecutionMiddleware,
    view: ToolExecutionInvocation,
    next: (branch: ResultRegistration) => Promise<ToolResult>,
  ): Promise<ToolResult> {
    if (!this.own) return middleware.execute(view, () => next(this));
    const branch = new ResultRegistration();
    this.active ??= new Set();
    this.active.add(branch);
    if (++this.calls > 1) this.single = undefined;

    let result: ToolResult | undefined;
    try {
      result = await middleware.execute({ ...view, onResultAppended: branch.register }, () => next(branch));
      return result;
    } finally {
      const entries = branch.collect(result);
      if (this.active?.delete(branch) && result && typeof result === "object") {
        if (this.calls === 1) this.single = entries;
        this.byResult ??= new WeakMap();
        // 多个分支返回同一实例时没有唯一归属，即便其中只有一个登记了回执。
        this.byResult.set(result, this.byResult.has(result) ? null : entries);
      }
    }
  }

  private collect(result?: ToolResult): Receipt[] {
    // 单次调用允许外层以新对象追加；多次调用只继承原样选回的唯一对象。
    const nested = this.calls === 1 ? this.single : result && this.byResult?.get(result);
    const own = this.own;
    this.close();
    if (!result || !own || (!nested?.length && !own.length)) return [];
    try {
      const content = result.content;
      if (typeof content !== "string") return [];
      // 每层都要保有此前的完整前缀，中途丢失的追加项不能由外层同文恢复。
      return [...(nested ?? []), ...own].filter(({ expected }) => content.startsWith(expected));
    } catch {
      return [];
    }
  }

  private close(): void {
    this.own = undefined;
    this.single = undefined;
    this.byResult = undefined;
    // 外层可能已返回，但仍有并行分支在途。仅撤回登记，不替调用方中断工具。
    this.active?.forEach((branch) => branch.close());
    this.active = undefined;
  }

  finish(forward?: Register): void {
    const entries = this.single;
    this.close();
    if (!entries || !forward) return;
    for (const { expected, ack } of entries) {
      try {
        void Promise.resolve(forward(expected, ack)).catch(() => {});
      } catch { /* 观察失败不改变工具结果 */ }
    }
  }
}
