import { randomUUID } from "node:crypto";
import path from "node:path";
import type { PermissionAsk, RuntimeSendRequest } from "@innocenceharness/harness-electron";
import type { ApprovalLifecycle } from "./approvalLifecycle";
import type { ApprovalDraft, ApprovalRecord, ApprovalStore } from "./pendingInputStore";
import { workspaceIdentity, type InputTarget } from "./pendingInputContext";
import { approvalDigest, readApprovalCall } from "./pendingApprovalHistory";
import { approvalChange, type ApprovalProofPorts } from "./pendingApprovalProof";
import { pendingInputs, requireSessionHistory } from "./sessions";

export interface ApprovalJournalPorts extends ApprovalProofPorts {
  closing(): boolean;
  resolve(id: string): InputTarget;
  changed(id: string): void;
}

const slot = (...keys: string[]) => JSON.stringify(keys);
const identifier = (id?: string) => id && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : "unknown-" + randomUUID();
const ref = ({ id, version, sessionId }: ApprovalRecord) => ({ id, version, sessionId });

function describe(
  sessionId: string, messageId: string, ask: PermissionAsk, manual: boolean, target: InputTarget,
): ApprovalDraft {
  const { call } = ask;
  const from = ask.origin ?? call.origin;
  const origin = from?.kind === "subagent" || from?.kind === "teammate" || from?.kind === "background"
    ? from.kind : target.background ? "background" : from?.taskId || target.taskId ? "task" :
      !manual ? "automation" : from?.kind === "main" && from.routeId === "main" && target.recoverable ? "main" : "unknown";
  const tool = ["Write", "Edit", "Read"].find((name) => name === call.toolName) as ApprovalDraft["tool"] | undefined;
  const workspaceRoot = ask.workspaceRoot && path.isAbsolute(ask.workspaceRoot) ? path.normalize(ask.workspaceRoot) : "";
  return {
    sessionId, sessionCreatedAt: requireSessionHistory(sessionId).createdAt, turnId: identifier(messageId),
    workspaceRoot, workspaceId: workspaceIdentity(workspaceRoot), taskId: from?.taskId || target.taskId,
    routeId: from?.routeId || target.routeId, origin, invocationId: identifier(call.invocationId),
    callDigest: approvalDigest(call.toolCallId ?? ""), argsDigest: approvalDigest(call.args), tool: tool ?? "other",
  };
}

/** 实时卡片等待与历史核对相互隔离。落盘确认前不把许可交给模型运行时。 */
export function createApprovalJournal(ports: ApprovalJournalPorts) {
  const manual = new Set<string>();
  const visible = new Set<string>();
  const claimed = new Map<string, { item: ApprovalRecord; store: ApprovalStore }>();

  async function run(request: RuntimeSendRequest, execute: () => Promise<void>) {
    const key = slot(request.sessionId, request.messageId);
    manual.add(key);
    try { await execute(); }
    finally {
      manual.delete(key);
      // 未等到相应的工具结果，不再占用实时位置。已认领记录只能核查。
      for (const [id, { item }] of claimed) {
        if (item.sessionId !== request.sessionId || item.turnId !== request.messageId) continue;
        claimed.delete(id);
        visible.delete(item.id);
        ports.changed(item.sessionId);
      }
    }
  }

  async function prepare(draft: ApprovalDraft, ask: PermissionAsk) {
    if (draft.origin !== "main" || draft.routeId !== "main" || draft.taskId || !draft.workspaceId ||
        (draft.tool !== "Write" && draft.tool !== "Edit") || !ask.call.toolCallId || !ask.call.invocationId) return;
    const resource = ask.call.resource;
    if (resource.action !== "write" || resource.kind !== "path") return;
    try {
      const change = await approvalChange(ports, draft, ask.call.args, "capture");
      if (resource.scope !== change.proof.path || !await readApprovalCall(ports.dataRoot(), draft)) return;
      draft.proof = change.proof;
    } catch {
      // 文件或上下文不完整时保留只读摘要。原始实时审批仍走原有权限系统。
    }
  }

  const lifecycle: ApprovalLifecycle = {
    closing: ports.closing,
    async open(sessionId, messageId, ask, canPublish = () => true) {
      const session = requireSessionHistory(sessionId);
      if (session.aux) return;
      const store = pendingInputs()?.approvals;
      if (!store) throw new Error("Approval storage unavailable");
      const interactive = manual.has(slot(sessionId, messageId));
      const draft = describe(sessionId, messageId, ask, interactive, ports.resolve(sessionId));
      // 子代理复用父回合的消息编号，但工具结果只由子代理自己的生命周期接收。
      const mainTurn = interactive && draft.origin === "main";
      const owner = () => pendingInputs()?.approvals === store && requireSessionHistory(sessionId) === session;
      await prepare(draft, ask);
      const item = await store.begin(draft, () => canPublish() && owner());
      visible.add(item.id);
      let settled = false;
      return {
        async settle(kind) {
          if (settled) return false;
          settled = true;
          let executing = false;
          try {
            if (kind === "shutdown") return !!await store.suspend(ref(item));
            if (kind !== "allow") return await store.remove(ref(item));
            const current = () => owner() && !ports.closing() && !ask.signal?.aborted &&
              (!interactive || manual.has(slot(sessionId, messageId)));
            // 已作出许可决定时先封存。落盘期间回合消失也不能让记录再次进入等待状态。
            const receipt = await store.claim(ref(item), owner);
            if (!receipt) return false;
            if (!current()) {
              ports.changed(sessionId);
              return false;
            }
            if (mainTurn && ask.call.invocationId) {
              claimed.set(slot(sessionId, messageId, ask.call.invocationId), { item: receipt, store });
              executing = true;
            } else {
              // 无可关联的主回合结果，明确的实时许可已结算，不能生成可执行的旧记录。
              await store.remove(ref(receipt));
            }
            return current();
          } finally {
            if (!executing) visible.delete(item.id);
          }
        },
      };
    },
    finished(sessionId, messageId, invocationId) {
      const key = slot(sessionId, messageId, invocationId);
      const receipt = claimed.get(key);
      if (!receipt) return;
      claimed.delete(key);
      const { store, item } = receipt;
      void store.remove(ref(item)).catch(() => false).then((removed) => {
        visible.delete(item.id);
        if (!removed) ports.changed(sessionId);
      });
    },
  };

  return { lifecycle, run, live: (id: string) => visible.has(id) };
}
