import type { InstructionReport } from "@innocenceharness/plugin-instructions/inspection";

export const instructionChannels = {
  instructionSessions: "instructions:sessions",
  readInstructions: "instructions:inspect",
  instructionSources: "instructions:sources",
  pickInstructionFile: "instructions:pick",
  previewInstructionImport: "instructions:preview",
  decideInstructionImport: "instructions:decide",
} as const;

export interface InstructionSessionRef { sessionId: string; createdAt: number }
export interface InstructionSession extends InstructionSessionRef { title: string; project?: string }
export type InstructionRootKind = "task" | "bound" | "configured" | "temporary";
export type InstructionMode = "actual" | "preview";
export type InstructionBlock = "readOnly" | "unsafeTarget" | "disabled" | "unavailable";
export type InstructionView =
  | { state: "unknown" | "unstarted" | "unavailable" | "disabled" }
  | { state: "actual" | "partial"; report: InstructionReport; rootKind: InstructionRootKind }
  | { state: "preview"; report: InstructionReport; rootKind: InstructionRootKind; blocked?: InstructionBlock; previewId: string };

export interface InstructionSource {
  /** 由主机颁发，不接受调用方传入绝对路径。 */
  id: string;
  name: string;
}

export interface InstructionLine {
  text: string;
  ending: "CRLF" | "LF" | "CR" | "none";
}

export interface InstructionImportPreview {
  ticket: string;
  source: string;
  destination: string;
  operation: "append" | "create";
  /** 保留尾部上下文之前的原有行数。 */
  priorLines: number;
  context: InstructionLine[];
  additions: InstructionLine[];
  addedBytes: number;
  /** 新增字节中有多少实际落在正文预算内。 */
  includedBytes: number;
  before: number;
  after: number;
  limit: number;
  /** 下一次载入时被截掉的起点正文总字节数。 */
  truncated: number;
  /** 从纳入变为跳过的上层文件完整路径。 */
  lost: string[];
}

export type InstructionImportError = InstructionBlock
  | "outsideFile" | "symlink" | "binary" | "incomplete" | "same" | "emptyFile"
  | "sourceChanged" | "targetChanged" | "writeFailed" | "uncertain" | "expired" | "busy";
export type InstructionOutcome<T> = { ok: true; value: T } | { ok: false; reason: InstructionImportError };
export interface InstructionSourceList { files: InstructionSource[]; truncated: boolean }

export interface WorkspaceInstructionsApi {
  instructionSessions(): Promise<InstructionSession[]>;
  readInstructions(session: InstructionSessionRef, mode: InstructionMode): Promise<InstructionView>;
  instructionSources(previewId: string): Promise<InstructionOutcome<InstructionSourceList>>;
  pickInstructionFile(previewId: string): Promise<InstructionOutcome<InstructionSource | null>>;
  previewInstructionImport(previewId: string, sourceId: string): Promise<InstructionOutcome<InstructionImportPreview>>;
  decideInstructionImport(ticket: string, decision: "confirm" | "cancel"): Promise<InstructionOutcome<null>>;
}
export interface WorkspaceInstructionProps {
  instructionsApi?: WorkspaceInstructionsApi;
  instructionSessionId?: string | null;
}
