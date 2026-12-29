/** 展示消息仅用于在本会话定位，历史身份、文件路径和读权限由宿主解析。 */
export interface TurnReviewQuery {
  sessionId: string;
  messageId: string;
}

export type TurnReviewIssue = "unverified" | "ignored" | "limit" | "interrupted" | "changed" | "storage";

export interface TurnReviewHunk {
  ref: string;
  before: string;
  after: string;
  context: string[];
  oldStart: number;
  newStart: number;
}

export interface TurnReviewFile {
  path: string;
  sources: ("write" | "edit")[];
  change: "created" | "modified" | "deleted";
  kind: "text" | "binary" | "large" | "empty";
  hunks: TurnReviewHunk[];
}

export interface TurnReviewView {
  state: "recorded" | "missing";
  inherited?: true;
  issues: TurnReviewIssue[];
  files: TurnReviewFile[];
}
