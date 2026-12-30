import type { InspectInstructions, InstructionInspection } from "@innocenceharness/plugin-instructions/inspection";
import type {
  InstructionBlock, InstructionImportError, InstructionImportPreview, InstructionOutcome, InstructionSourceList,
} from "../../shared/workspaceInstructionsIpc";

/** 主机绑定当前窗口文档、会话、任务、路由与有效工作区。 */
export interface InstructionImportTarget {
  root: string;
  excludedRoots?: readonly string[];
  snapshot: InstructionInspection;
  inspect: InspectInstructions;
  signal: AbortSignal;
  active(): boolean;
  verify(): Promise<boolean>;
  /** 在写入前锁定此任务与工作区，工作区变化或关闭时拒绝。 */
  withWorkspace<T>(run: () => Promise<T>): Promise<T>;
}

export interface InstructionImportPlan {
  preview: Omit<InstructionImportPreview, "ticket">;
  commit(): Promise<InstructionOutcome<null>>;
}

export interface InstructionSourceFiles {
  list: InstructionSourceList;
  /** 仅由主机持有，限定于本次列表。 */
  paths: ReadonlyMap<string, string>;
}

export interface InstructionImportEngine {
  blocked(target: InstructionImportTarget): Promise<InstructionBlock | undefined>;
  sources(target: InstructionImportTarget): Promise<InstructionOutcome<InstructionSourceFiles>>;
  prepare(target: InstructionImportTarget, source: string): Promise<InstructionOutcome<InstructionImportPlan>>;
}
export type { InstructionImportError };
