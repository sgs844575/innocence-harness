import type { HookEvent } from "./config";

/** 观察端口只接收受限摘要，不能把执行输入、异常、命令参数或环境透传给宿主。 */
export interface HookRunInfo {
  event: HookEvent;
  executable?: string;
  hiddenArgs?: boolean;
  tool?: string;
  childId?: string;
}

export interface HookRunOutput {
  /** 隐藏的片段使用固定的 [hidden]，由显示端本地化。 */
  text: string;
  hidden: boolean;
  truncated: boolean;
}

export type HookRunStatus =
  | "ok" | "blocked" | "nonzero" | "launch" | "failed" | "timeout" | "cancelled" | "condition" | "denied";
export type HookRunFeedback = "none" | "pending" | "input" | "append" | "toolResult" | "unreported" | "noFeed";

export interface HookRunOutcome {
  status: HookRunStatus;
  exitCode?: number;
  output?: HookRunOutput;
  feedback: HookRunFeedback;
}

export interface HookRunHandle {
  /** 只在进程真正启动时调用。宿主从此时起单独计算执行耗时。 */
  started(): void;
  /** 每次尝试独立结算，条件或权限跳过等未启动路径也在此记录。 */
  finish(outcome: HookRunOutcome): void;
  /** 必须由实际队列、入账回执或撤销触发。已清除的记录不补建。 */
  feedback(value: HookRunFeedback): void;
}

export interface HookRunObserver {
  open(info: HookRunInfo): HookRunHandle | undefined;
}
