import type { Message, TextPart, ToolResultPart } from "@innocenceharness/harness-session";

interface Receipt {
  expected: string;
  ack: () => void;
}

export interface InputReceipt extends Receipt {
  part: TextPart;
}

// 观察不参与执行成败，也不让异步观察者阻塞下一步。
function notify(ack: () => void): void {
  try {
    void Promise.resolve(ack()).catch(() => {});
  } catch { /* 忽略观察者异常 */ }
}

export function appendInput(history: Message[], input: Message, receipts?: InputReceipt[]): void {
  // 账本拥有消息及片段列表，片段沿用原实例以便检查是否被替换。
  const index = history.length;
  history.push({ role: input.role, parts: [...input.parts] });
  if (!receipts?.length) return;
  const stored = history[index];
  for (const { part, expected, ack } of receipts.splice(0)) {
    if (stored?.role === "user" && stored.parts.includes(part) && part.type === "text" && part.text === expected) {
      notify(ack);
    }
  }
}

/** 每个实际执行实例单独登记；模型的调用编号允许在同一批中重复。 */
export class ResultReceipts {
  private readonly waiting: Receipt[] = [];

  readonly register = (expected: string, ack: () => void) => {
    this.waiting.push({ expected, ack });
  };

  track(part: ToolResultPart, receipts: Map<ToolResultPart, ResultReceipts>): void {
    if (this.waiting.length) receipts.set(part, this);
  }

  commit(part: ToolResultPart): void {
    for (const { expected, ack } of this.waiting.splice(0)) {
      // 外层可继续追加，覆盖或替换前缀则原回执失效。
      if (part.content.startsWith(expected)) notify(ack);
    }
  }
}

export function appendResults(
  history: Message[], parts: ToolResultPart[], receipts: Map<ToolResultPart, ResultReceipts>,
): void {
  const index = history.length;
  history.push({ role: "user", parts });
  if (!receipts.size) return;
  const stored = history[index];
  if (stored?.role === "user") {
    for (const part of stored.parts) {
      if (part.type === "toolResult") receipts.get(part)?.commit(part);
    }
  }
  receipts.clear();
}
