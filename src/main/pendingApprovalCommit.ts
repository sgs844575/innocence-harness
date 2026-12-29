import { createGitAdapter } from "@innocenceharness/task-git";
import { sha256Bytes } from "@innocenceharness/task-workspace";
import { captureBytes } from "./turnReviewCapturePaths";
import { workspaceLease } from "./turnRestoreHost";
import { readApprovalCall } from "./pendingApprovalHistory";
import type { ApprovalRecord, ApprovalStore } from "./pendingInputStore";
import { approvalChange, ApprovalFailure, requireApproval, type ApprovalProofPorts } from "./pendingApprovalProof";

export async function preparePendingChange(
  ports: ApprovalProofPorts, record: ApprovalRecord, phase: "preview" | "approve", parents?: string,
) {
  const args = await readApprovalCall(ports.dataRoot(), record);
  requireApproval(args, "uncertain");
  return approvalChange(ports, record, args, phase, parents);
}

/** 已经验证的单文件决定。临时文件、竞争检查和回滚共用普通会话还原的文件事务。 */
export async function applyPendingChange(
  ports: ApprovalProofPorts, store: ApprovalStore, record: ApprovalRecord,
  current: () => boolean, signal: AbortSignal,
) {
  const { proof } = record;
  requireApproval(proof, "unsupported");
  const live = () => current() && !signal.aborted && ports.mode() === proof.permissionMode;
  const initial = await preparePendingChange(ports, record, "preview");
  requireApproval(live(), "stale");
  const withWorkspace = workspaceLease(ports.dataRoot, signal);
  return withWorkspace(initial.root, async () => {
    requireApproval(live(), "stale");
    const { root, identity, after } = await preparePendingChange(ports, record, "approve");
    requireApproval(root === initial.root && live(), "stale");
    const { id, sessionId, version } = record;
    const claimed = await store.claim({ sessionId, id, version }, live);
    requireApproval(claimed, "stale");

    let replaced = false;
    let started = false;
    let problem: ApprovalFailure | undefined;
    const { path, beforeHash, afterHash } = proof;
    try {
      const result = await createGitAdapter().applyAccepted({
        mode: "baseline", root, files: [{ path, expectedHash: beforeHash, restoreHash: afterHash }],
        async readContent(hash) {
          requireApproval(hash === afterHash && live(), "stale");
          return after;
        },
        guard: {
          active: live,
          async read(name) {
            requireApproval(name === path, "stale");
            return captureBytes(root, path, 256 * 1024);
          },
          async beforeReplace(name) {
            try {
              requireApproval(live() && name === path, "stale");
              const checked = await preparePendingChange(ports, record, "preview", started ? identity : undefined);
              requireApproval(checked.root === root && live(), "stale");
              started = true;
            } catch (error) {
              problem = error instanceof ApprovalFailure ? error : new ApprovalFailure("unavailable");
              throw problem;
            }
          },
        },
      });
      requireApproval(result.applied.length === 1 && result.applied[0] === path && !result.conflicts.length, "conflict");
      replaced = true;
      const actual = await captureBytes(root, path, 256 * 1024);
      requireApproval(actual && sha256Bytes(actual) === afterHash, "uncertain");
      requireApproval(await store.remove({ sessionId, id, version: claimed.version }), "uncertain");
    } catch (error) {
      // 认领已持久化，退出、确认或回滚中断时只供核查，绝不自动退回可执行状态。
      if (problem && !replaced) throw problem;
      if (error instanceof ApprovalFailure) throw error;
      throw new ApprovalFailure("uncertain");
    }
  });
}
