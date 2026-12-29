import type { TaskCommandGit } from "@innocenceharness/task-core";

/** 仅由宿主确定归属，workspaceRoot 是本机的规范绝对路径。 */
export type TurnReviewScope = {
  sessionId: string;
  routeId: string;
  turnId: string;
  workspaceRoot: string;
};

export type TurnReviewIdentity = Pick<TurnReviewScope, "sessionId" | "routeId" | "turnId">;

export const TURN_REVIEW_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const TURN_REVIEW_MAX_TURN_BYTES = 16 * 1024 * 1024;
export const TURN_REVIEW_MAX_FILES = 100;
export const TURN_REVIEW_MAX_HUNKS = 128;

/** 允许调用方将容量和历史保留范围收紧，不放宽存储的固定上限。 */
export interface TurnReviewLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTurnBytes: number;
  maxSnapshots: number;
  maxExpired: number;
  maxObjectBytes: number;
}

export type TurnReviewSource = "write" | "edit";
export type TurnReviewIssue = "unverified" | "ignored" | "limit" | "interrupted" | "changed" | "storage";

export type TurnReviewInputFile = {
  path: string;
  sources: TurnReviewSource[];
  before: Uint8Array | null;
  after: Uint8Array | null;
};

export type TurnReviewRecord = TurnReviewScope & {
  files: TurnReviewInputFile[];
  issues: TurnReviewIssue[];
};

export type TurnReviewFile = {
  path: string;
  sources: TurnReviewSource[];
  beforeHash: string | null;
  afterHash: string | null;
  restoration?: "restored" | "uncertain";
  accepted?: true;
  hunkDecisions?: { ref: string; state: "accepted" | "restored" }[];
};

export type StoredTurnReview = TurnReviewScope & {
  files: TurnReviewFile[];
  issues: TurnReviewIssue[];
  version: string;
};

export type TurnReviewHunk = {
  ref: string;
  before: string;
  after: string;
  context: string[];
  oldStart: number;
  newStart: number;
};

export type TurnReviewDiff = {
  kind: "text" | "binary" | "large" | "empty";
  hunks: TurnReviewHunk[];
};

export interface TurnReviewTarget {
  path: string;
  refs: readonly string[];
}

export interface TurnRestoreInput {
  scope: TurnReviewScope;
  version: string;
  paths: readonly string[];
  parts?: readonly TurnReviewTarget[];
  /** 宿主在发布锁内最后复核一次本次审批、会话和权限。 */
  authorize: () => Promise<boolean>;
  apply: TaskCommandGit["applyAccepted"];
}

export type TurnRestoreOutcome = "applied" | "stale" | "conflict" | "denied" | "failed" | "uncertain";
export type TurnDecisionInput = Omit<TurnRestoreInput, "apply"> & {
  action: "accept" | "reopen";
  /** 耗时校验和临时文件写入后复核当前读权限与会话状态，不可再申请任何权限。 */
  revalidate?: () => Promise<boolean>;
};
export type TurnDecisionOutcome = "accepted" | "reopened" | "denied" | "stale" | "failed" | "uncertain";

export interface TurnReviewStore {
  save(record: TurnReviewRecord): Promise<void>;
  restore(input: TurnRestoreInput): Promise<TurnRestoreOutcome>;
  decide(input: TurnDecisionInput): Promise<TurnDecisionOutcome>;
  read(scope: TurnReviewScope): Promise<StoredTurnReview | null>;
  /** 仅查看历史；不能用此身份替代写入前的工作区校验。 */
  get(identity: TurnReviewIdentity): Promise<StoredTurnReview | null>;
  content(hash: string): Promise<Uint8Array>;
  /** 重发后删除指定记录，保留其他清单引用的对象。 */
  remove(identities: readonly TurnReviewIdentity[]): Promise<void>;
  /** 清空本会话的全部记录及其对象；根目录由宿主管理。 */
  clear(sessionId: string): Promise<void>;
}
