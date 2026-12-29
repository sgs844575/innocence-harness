import path from "node:path";
import { sha256Bytes, turnReviewDiff } from "@innocenceharness/task-workspace";
import type { ApprovalBlock, ApprovalChange } from "../shared/pendingApprovalIpc";
import type { ApprovalDraft, ApprovalEvidence } from "./pendingInputStore";
import { approvalDigest } from "./pendingApprovalHistory";
import { workspaceIdentity } from "./pendingInputContext";
import { readProjectRules } from "./projectRuleStore";
import { turnReviewBoundary, type TurnReviewRoots } from "./turnReviewBoundary";
import { captureBytes, captureExclusions, capturePath } from "./turnReviewCapturePaths";
import { writableIdentity } from "./turnRestoreFiles";
import { createTurnRestorePolicy, type TurnRestorePolicyPorts } from "./turnRestorePolicy";

export type FilePlanner = (
  toolName: "Edit" | "Write", args: Readonly<Record<string, unknown>>, before: Uint8Array | null,
) => Uint8Array | null;
export interface ApprovalProofPorts extends TurnReviewRoots, TurnRestorePolicyPorts {
  planner(record: ApprovalDraft, capture: boolean): Promise<FilePlanner | null>;
}

export interface VerifiedChange {
  root: string;
  proof: ApprovalEvidence;
  after: Uint8Array;
  changes: ApprovalChange[];
  identity: string;
}

export class ApprovalFailure extends Error {
  constructor(readonly reason: ApprovalBlock) { super(reason); }
}
export function requireApproval(value: unknown, reason: ApprovalBlock): asserts value {
  if (!value) throw new ApprovalFailure(reason);
}

/** 所有阶段都重新读取权限、工具能力和当前原件。原始参数只来自权限引擎或原转录。 */
export async function approvalChange(
  ports: ApprovalProofPorts, record: ApprovalDraft, args: Record<string, unknown>,
  phase: "capture" | "preview" | "approve", creatingParents?: string,
): Promise<VerifiedChange> {
  const saved = record.proof;
  const { tool, sessionId, routeId, workspaceRoot } = record;
  requireApproval(record.origin === "main" && !record.taskId && routeId === "main" &&
    (tool === "Write" || tool === "Edit") && (phase === "capture" || saved), "unsupported");
  requireApproval(typeof args.path === "string" && approvalDigest(args) === record.argsDigest, "stale");
  requireApproval(record.workspaceId && workspaceIdentity(workspaceRoot) === record.workspaceId, "workspace");
  const boundary = await turnReviewBoundary(ports, record);
  requireApproval(boundary && workspaceIdentity(boundary.workspaceRoot) === record.workspaceId, "workspace");
  const root = boundary.workspaceRoot;
  const relative = capturePath(workspaceRoot, path.resolve(workspaceRoot, args.path));
  requireApproval(!saved || saved.path === relative, "stale");
  requireApproval(await boundary.allows(relative) && !(await captureExclusions(root, [relative])).size, "denied");
  const planner = await ports.planner(record, phase === "capture");
  requireApproval(planner, "unsupported");
  const permissionMode = ports.mode();
  const rulesVersion = approvalDigest((await readProjectRules(root)).version);
  requireApproval(!saved || saved.permissionMode === permissionMode && saved.rulesVersion === rulesVersion, "denied");
  const policy = createTurnRestorePolicy(ports);
  const allowed = await policy({
    sessionId, routeId, workspaceRoot: root, files: [{ path: relative, sources: [tool === "Write" ? "write" : "edit"] }],
  }, [relative], phase === "approve" ? "approve" : "preview", { name: tool, args });
  requireApproval(allowed, "denied");

  const before = await captureBytes(root, relative, 256 * 1024);
  const beforeHash = before === null ? null : sha256Bytes(before);
  requireApproval(!saved || beforeHash === saved.beforeHash, "conflict");
  const identity = await writableIdentity(root, { path: relative, afterHash: beforeHash });
  requireApproval(identity, "conflict");
  // 事务只能补齐此前不存在的上级目录，已有的目录链与原文件必须完整保留。
  if (saved && approvalDigest(identity) !== saved.identity) {
    requireApproval(before === null && creatingParents && approvalDigest(creatingParents) === saved.identity &&
      identity.endsWith(":" + creatingParents), "conflict");
  }
  const after = planner(tool, structuredClone(args), before);
  requireApproval(after, "unsupported");
  const afterHash = sha256Bytes(after);
  requireApproval(!saved || afterHash === saved.afterHash, "conflict");
  const diff = turnReviewDiff(relative, before, after);
  requireApproval(diff.kind === "text" && diff.hunks.length, "unsupported");
  const changes = diff.hunks.map(({ oldStart, newStart, before, after }) => ({ oldStart, newStart, before, after }));
  requireApproval(changes.every((part) => !/[\u202a-\u202e\u2066-\u2069]/u.test(part.before + part.after)), "unsupported");
  requireApproval(ports.mode() === permissionMode &&
    approvalDigest((await readProjectRules(root)).version) === rulesVersion, "denied");
  return {
    root, identity, changes, after,
    proof: { path: relative, beforeHash, afterHash, identity: approvalDigest(identity), permissionMode, rulesVersion },
  };
}
