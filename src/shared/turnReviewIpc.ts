/** 展示消息仅用于在本会话定位，历史身份、文件路径和读权限由宿主解析。 */
export interface TurnReviewQuery {
  sessionId: string;
  messageId: string;
}

export type TurnReviewIssue = "unverified" | "ignored" | "limit" | "interrupted" | "changed" | "storage" | "uncertain";

export interface TurnReviewHunk {
  /** ref 保留历史定位，操作只能使用主机为当前版本签发的 id。 */
  id?: string;
  status?: "accepted" | "restored";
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
  status?: "pending" | "accepted" | "restored" | "conflict" | "unavailable";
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

export interface TurnReviewPartSelection {
  fileId: string;
  hunkIds: string[];
}

export interface TurnReviewSelection extends TurnReviewQuery {
  version: string;
  /** 整个文件与部分区块不能重复指定同一文件。 */
  fileIds: string[];
  parts?: TurnReviewPartSelection[];
}

export type TurnReviewApprovalFile = Pick<TurnReviewFile, "path" | "change"> & {
  /** 原始差异中的区块序号和起始行，均从 1 计数。省略时为整文件。 */
  hunks?: { index: number; line: number }[];
};

export type TurnReviewFailure = "stale" | "denied" | "conflict" | "unavailable" | "failed" | "uncertain";
export type TurnReviewCommand =
  | ({ action: "prepare" } & TurnReviewSelection)
  | ({ action: "accept" | "reopen" } & TurnReviewSelection)
  | ({ action: "answer"; ticket: string; approve: boolean } & TurnReviewQuery)
  | ({ action: "compare"; version: string; fileId: string } & TurnReviewQuery);

export type TurnReviewResult =
  | { state: "approval"; ticket: string; workspaceRoot: string; files: TurnReviewApprovalFile[] }
  | { state: "comparison"; path: string; kind: TurnReviewFile["kind"]; hunks: TurnReviewHunk[]; partial?: true }
  | { state: "accepted" | "reopened" }
  | { state: "applied" | "cancelled" }
  | { state: "error"; reason: TurnReviewFailure };

export type TurnReviewCommandPort = (command: TurnReviewCommand) => Promise<TurnReviewResult>;
