import path from "node:path";
import { capturePath } from "./turnReviewCapturePaths";
import {
  check, count, digest, field, fields, HASH, ID, MAX_RECORD_BYTES, ownerFields, UUID,
  type PendingInputRef, type PendingOwner,
} from "./pendingInputStorageFields";

export interface ApprovalEvidence {
  path: string;
  identity: string;
  beforeHash: string | null;
  afterHash: string;
  rulesVersion: string;
  permissionMode: "ask" | "auto" | "plan" | "full";
}

export interface ApprovalDraft extends PendingOwner {
  origin: "main" | "task" | "subagent" | "background" | "teammate" | "automation" | "unknown";
  invocationId: string;
  callDigest: string;
  argsDigest: string;
  tool: "Edit" | "Write" | "Read" | "other";
  proof?: ApprovalEvidence;
}

export interface ApprovalRecord extends ApprovalDraft {
  kind: "approval";
  id: string;
  version: string;
  createdAt: number;
  order: number;
  state: "waiting" | "claimed" | "expired";
  suspended?: true;
}

export interface ApprovalStore {
  begin(input: ApprovalDraft, current?: () => boolean): Promise<ApprovalRecord>;
  list(sessionId: string): Promise<ApprovalRecord[]>;
  suspend(ref: PendingInputRef): Promise<ApprovalRecord | null>;
  claim(ref: PendingInputRef, current?: () => boolean): Promise<ApprovalRecord | null>;
  remove(ref: PendingInputRef, current?: () => boolean): Promise<boolean>;
}

/** 仅持久化主路由文件操作的相对路径与核验依据。原调用参数只能来自权威转录。 */
function evidence(input: ApprovalEvidence, owner: PendingOwner, tool: "Edit" | "Write"): ApprovalEvidence {
  const { path: relative, identity, beforeHash, afterHash, rulesVersion, permissionMode } = input;
  check(owner.workspaceRoot && owner.workspaceId && !owner.taskId && owner.routeId === "main");
  check(typeof relative === "string" && relative.length <= 1024 && !/[\x00-\x1f]/.test(relative));
  check(capturePath(owner.workspaceRoot, path.join(owner.workspaceRoot, relative)) === relative);
  check(field(identity, HASH) && field(afterHash, HASH) && field(rulesVersion, HASH));
  check(beforeHash === null ? tool === "Write" : field(beforeHash, HASH));
  check(["ask", "auto", "plan", "full"].includes(permissionMode));
  return fields(input, { path: relative, identity, beforeHash, afterHash, rulesVersion, permissionMode });
}

function draftFields(input: ApprovalDraft): ApprovalDraft {
  const owner = ownerFields(input);
  const { origin, invocationId, callDigest, argsDigest, tool, proof } = input;
  check(["main", "task", "subagent", "background", "teammate", "automation", "unknown"].includes(origin));
  check(["Edit", "Write", "Read", "other"].includes(tool));
  check(field(invocationId, ID) && field(callDigest, HASH) && field(argsDigest, HASH));
  const draft = { ...owner, origin, invocationId, callDigest, argsDigest, tool };
  if (proof === undefined) return { ...draft, proof: undefined };
  check(origin === "main" && (tool === "Edit" || tool === "Write") && !invocationId.startsWith("unknown-"));
  return { ...draft, proof: evidence(proof, owner, tool) };
}

export function copyApproval(input: ApprovalDraft): ApprovalDraft {
  return fields(input, draftFields(input));
}

export function makeApproval(input: Omit<ApprovalRecord, "version">): ApprovalRecord {
  const { id, createdAt, order, state, suspended } = input;
  check(field(id, UUID) && count(createdAt) && count(order) && order > 0);
  check(state === "claimed" || state === "waiting" || state === "expired");
  check(suspended === undefined || (suspended === true && state === "waiting"));
  const record = {
    ...draftFields(input), kind: "approval" as const, id, createdAt, order, state, ...(suspended && { suspended }),
  };
  const result = { ...record, version: digest(JSON.stringify(record)) };
  check(Buffer.byteLength(JSON.stringify(result)) + suspensionReserve(result) <= MAX_RECORD_BYTES);
  return result;
}

export const suspensionReserve = (item: ApprovalRecord) =>
  item.state === "waiting" && !item.suspended ? ',"suspended":true'.length : 0;
