/** 展示消息仅用于在本会话定位，历史身份、文件路径和读权限由宿主解析。 */
export interface TurnReviewQuery {
  sessionId: string;
  messageId: string;
}

export type TurnReviewIssue = "unverified" | "ignored" | "limit" | "interrupted" | "changed" | "storage" | "uncertain";

export interface TurnReviewHunk {
  ref: string;
  before: string;
  after: string;
  context: string[];
  oldStart: number;
  newStart: number;
}

export interface TurnReviewFile {
  /** 仅在可操作的真实轮次上提供，操作时不从客户端接收文件路径或内容。 */
  id?: string;
  status?: "pending" | "restored" | "conflict" | "unavailable";
  comparable?: boolean;
  path: string;
  sources: ("write" | "edit")[];
  change: "created" | "modified" | "deleted";
  kind: "text" | "binary" | "large" | "empty";
  hunks: TurnReviewHunk[];
}

export interface TurnReviewView {
  version?: string;
  state: "recorded" | "missing";
  inherited?: true;
  issues: TurnReviewIssue[];
  files: TurnReviewFile[];
}

export interface TurnReviewSelection extends TurnReviewQuery {
  version: string;
  fileIds: string[];
}

export type TurnReviewFailure = "stale" | "denied" | "conflict" | "unavailable" | "failed" | "uncertain";
export type TurnReviewCommand =
  | ({ action: "prepare" } & TurnReviewSelection)
  | ({ action: "answer"; ticket: string; approve: boolean } & TurnReviewQuery)
  | ({ action: "compare"; version: string; fileId: string } & TurnReviewQuery);

export type TurnReviewResult =
  | { state: "approval"; ticket: string; workspaceRoot: string; files: Pick<TurnReviewFile, "path" | "change">[] }
  | { state: "comparison"; path: string; kind: TurnReviewFile["kind"]; hunks: TurnReviewHunk[] }
  | { state: "applied" | "cancelled" }
  | { state: "error"; reason: TurnReviewFailure };

export type TurnReviewCommandPort = (command: TurnReviewCommand) => Promise<TurnReviewResult>;
