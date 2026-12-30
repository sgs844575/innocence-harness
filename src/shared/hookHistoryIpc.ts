/** 钩子执行记录只在本次应用进程内存在。配置与历史分开，记录没有执行或授权能力。 */
export const hookHistoryChannels = {
  readHookHistory: "hook-history:read",
  clearHookHistory: "hook-history:clear",
  hookHistoryChanged: "hook-history:changed",
} as const;

export interface HookHistoryRef {
  sessionId: string;
  createdAt: number;
}

export interface HookHistorySession extends HookHistoryRef {
  title: string;
  project?: string;
}

export type HookHistoryEvent = (typeof import("./hookSettingsIpc").HOOK_EVENT_IDS)[number];
export type HookHistoryStatus =
  | "run" | "ok" | "blocked" | "nonzero" | "launch" | "failed" | "timeout" | "cancelled" | "condition" | "denied";
export type HookHistoryFeedback = "none" | "pending" | "input" | "append" | "toolResult" | "unreported" | "noFeed";

export interface HookHistoryRow {
  id: string;
  source: "user" | "project" | "plugin" | "unknown";
  plugin?: string;
  event: HookHistoryEvent;
  startedAt: number;
  durationMs?: number;
  status: HookHistoryStatus;
  exitCode?: number;
  feedback: HookHistoryFeedback;
  /** 获得实际回执时能核实的接收轮号。 */
  turn?: number;
  routeId?: string;
  childId?: string;
  tool?: string;
  executable?: string;
  hiddenArgs?: boolean;
  /** 最多 512 个字符。仅将 [hidden] 替换为本地化占位符。 */
  output?: { text: string; hidden: boolean; truncated: boolean };
  /** 完成后才发放，打开确认框时冻结；行编号本身不具备清除权限。 */
  clearToken?: string;
}

export interface HookHistorySnapshot {
  revision: number;
  /** 只在清除回执中包含实际移除数量。 */
  cleared?: number;
  sessions: HookHistorySession[];
  selected: HookHistorySession | null;
  /** 请求的会话已失效，区别于尚未选择。 */
  expired: boolean;
  /** 执行中在前，组内按开始时间降序。 */
  rows: HookHistoryRow[];
}

export interface HookHistoryClear extends HookHistoryRef {
  tokens: string[];
}

export interface HookHistoryApi {
  /** 首次打开时可只传当前会话编号，其后传带创建时间的身份。 */
  readHookHistory(target: HookHistoryRef | string | null, current?: HookHistoryRef): Promise<HookHistorySnapshot>;
  clearHookHistory(request: HookHistoryClear, current?: HookHistoryRef): Promise<HookHistorySnapshot>;
  onHookHistoryChanged(callback: (revision: number) => void): () => void;
}
