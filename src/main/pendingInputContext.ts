import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { RuntimeSendRequest } from "@innocenceharness/harness-electron";
import type { AttachmentPart } from "../shared/ipc";
import type { PendingInputReason } from "../shared/pendingRecoveryIpc";
import { appDataRoot } from "./appDataRoot";
import { validateAttachmentsForSend } from "./attachments";
import { checkPendingAttachments } from "./pendingAttachments";
import type { PendingInputRecord, PendingInputStore } from "./pendingInputStore";
import { getSidebarState, pendingInputs, requireSessionHistory } from "./sessions";

export interface InputTarget {
  taskId: string;
  routeId: string;
  workspaceRoot: string;
  recoverable: boolean;
  background?: boolean;
}

export interface InputContext {
  resolve(id: string): InputTarget;
  unavailable(id: string): boolean;
  running(id: string): boolean;
  vision(): boolean | undefined;
}

/** 即便目录名相同，替换后的项目也不是原来的投递目标。发布前回调须同步复核。 */
export function workspaceIdentity(root: string): string {
  if (!path.isAbsolute(root)) return "";
  try {
    const stat = fs.statSync(root, { bigint: true });
    if (!stat.isDirectory() || !stat.ino) return "";
    const identity = [fs.realpathSync.native(root), stat.dev, stat.ino, stat.birthtimeNs].join("\0");
    return createHash("sha256").update(identity).digest("hex");
  } catch {
    return "";
  }
}

export function unavailableReason(
  ports: InputContext, record: PendingInputRecord, recovering: boolean, checkBusy: boolean,
): PendingInputReason | undefined {
  if (record.state === "claimed") return "uncertain";
  if (record.state === "expired") return "expired";
  const id = record.sessionId;
  try {
    if (ports.unavailable(id)) return "unavailable";
    const session = requireSessionHistory(id);
    if (session.createdAt !== record.sessionCreatedAt || session.aux || getSidebarState().archived[id]) return "route";
    if (recovering && record.taskId) return "task";
    const target = ports.resolve(id);
    if ((recovering && (!target.recoverable || record.background)) || !!target.background !== !!record.background ||
        target.taskId !== record.taskId || target.routeId !== record.routeId) return "route";
    if (!record.workspaceId || target.workspaceRoot !== record.workspaceRoot ||
        workspaceIdentity(target.workspaceRoot) !== record.workspaceId) return "workspace";
    if (checkBusy && ports.running(id)) return "active";
  } catch {
    return "unavailable";
  }
}

function incompatible(parts: readonly AttachmentPart[], vision: boolean | undefined) {
  return vision !== true && parts.some((p) => p.representations.some((r) => r.kind === "image"));
}

export async function attachmentReason(ports: InputContext, record: PendingInputRecord): Promise<PendingInputReason | undefined> {
  const parts = record.attachments;
  if (!parts.length) return;
  try {
    await checkPendingAttachments(appDataRoot(), parts);
    if (incompatible(parts, ports.vision())) return "unsupported";
    await validateAttachmentsForSend(parts, ports.vision());
  } catch {
    return "missing";
  }
}

export function pendingDelivery(
  ports: InputContext, store: PendingInputStore, record: PendingInputRecord,
  current: () => boolean, recovering: boolean, turnId: string, confirmed?: () => void,
): NonNullable<RuntimeSendRequest["pendingInput"]> {
  let receipt: PendingInputRecord | null = null;
  const valid = () => current() && pendingInputs() === store &&
    !unavailableReason(ports, record, recovering, false) && !incompatible(record.attachments, ports.vision());
  return {
    current: valid,
    async claim(target) {
      if (receipt || !path.isAbsolute(target.workspaceRoot) || path.normalize(target.workspaceRoot) !== record.workspaceRoot ||
          (target.kind === "steer" ? recovering || record.kind !== "steer" : target.turnId !== turnId) ||
          !valid() || await attachmentReason(ports, record)) return false;
      const { sessionId, id, version } = record;
      const next = await store.claim({ sessionId, id, version }, target.turnId, valid);
      if (!next) return false;
      receipt = next;
      return valid();
    },
    async stored() {
      if (!receipt) return;
      confirmed?.();
      const { sessionId, id, version } = receipt;
      await store.remove({ sessionId, id, version });
    },
  };
}
