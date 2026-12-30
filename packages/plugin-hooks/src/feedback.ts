import type { Message, MessageProcessorContext } from "@innocenceharness/harness-session";
import type { ToolExecutionInvocation } from "@innocenceharness/harness-tools";
import { safely, type Feedback } from "./observation";
import { renderWarningReminder } from "./wording";

export interface Contribution {
  text: string;
  feedback?: Feedback;
}

export interface InputBlock {
  text: string;
  contributors: Contribution[];
  delayed?: boolean;
}

// 回执只持有这一次追加的记录句柄，不保留输入、命令或工具正文。
function confirmation(
  reports: Feedback[], lifetime: AbortSignal, value: "input" | "append" | "toolResult",
) {
  let applied = false;
  return () => {
    if (applied || lifetime.aborted) return;
    applied = true;
    for (const report of reports) report(value);
  };
}

/** 模型反馈仍按原来的块结构追加。启动或警告共用一块时，其证据同时属于所有贡献者。 */
export function appendInput(
  message: Message, context: MessageProcessorContext, block: InputBlock, lifetime: AbortSignal,
): void {
  const part = { type: "text" as const, text: block.text };
  message.parts.push(part);
  const reports = block.contributors.flatMap(item => item.feedback ? [item.feedback] : []);
  if (!reports.length || lifetime.aborted) return;
  const ack = confirmation(reports, lifetime, block.delayed ? "append" : "input");
  safely(() => context.onInputAppended?.(part, ack));
}

export function observeResult(
  invocation: ToolExecutionInvocation, expected: string, feedback: Feedback | undefined, lifetime: AbortSignal,
): void {
  if (!feedback || lifetime.aborted) return;
  const ack = confirmation([feedback], lifetime, "toolResult");
  safely(() => invocation.onResultAppended?.(expected, ack));
}

export function warningBlock(warnings: Contribution[]): InputBlock {
  return { text: renderWarningReminder(warnings.map(item => item.text)), contributors: warnings };
}

/** 延后提示的顺序保持为最近一次否决、回合结束输出、合并警告。 */
export class DeferredFeedback {
  private continuation?: Contribution;
  private readonly ends: Contribution[] = [];
  private readonly warnings: Contribution[] = [];

  constructor(readonly lifetime: AbortSignal) {}

  veto(note: Contribution) {
    if (this.lifetime.aborted) return;
    this.continuation?.feedback?.("unreported");
    this.continuation = note;
    note.feedback?.("pending");
  }

  enqueue(notes: Contribution[], warnings: Contribution[]) {
    if (this.lifetime.aborted) return;
    this.ends.push(...notes);
    this.warnings.push(...warnings);
    for (const item of [...notes, ...warnings]) item.feedback?.("pending");
  }

  take(): InputBlock[] {
    const notes = this.ends.splice(0);
    const warnings = this.warnings.splice(0);
    if (this.continuation) notes.unshift(this.continuation);
    this.continuation = undefined;
    // 被取出、替换、或实例释放都不是已追加，真正的确认由写入端发出。
    for (const item of notes) item.feedback?.("unreported");
    for (const item of warnings) item.feedback?.("unreported");
    if (this.lifetime.aborted) return [];
    const blocks: InputBlock[] = notes.map(note => ({ text: note.text, contributors: [note], delayed: true }));
    if (warnings.length) blocks.push({ ...warningBlock(warnings), delayed: true });
    return blocks;
  }
}
