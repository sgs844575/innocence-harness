/** 只含模型本次收到的正文统计及文件选择依据，不含正文。 */
export type InstructionCandidateReason =
  | "selected" | "lower" | "alias" | "blank" | "notFile" | "denied" | "unsafe" | "missing" | "binary";
export interface InstructionCandidate {
  name: string;
  reason: InstructionCandidateReason;
  bytes?: number;
}
export interface InstructionLayer {
  directory: string;
  candidates: InstructionCandidate[];
  /** 按磁盘实际大小写记录该层入选名称，超额跳过仍记录。 */
  fileName?: string;
  state: "included" | "truncated" | "skipped" | "empty" | "blocked";
  bytes: number;
  used: number;
}
export interface InstructionReport {
  root: string;
  boundary: "repo" | "worktree" | "solo" | "restricted";
  layers: InstructionLayer[];
  used: number;
  limit: number;
}
export interface InstructionInspection {
  report: InstructionReport;
  /** 非公开的稳定指纹，覆盖真实目录与候选文件身份、内容及选取结果，供确认前复核。 */
  revision: string;
  /** 按层合并的完整提示片段。没有实际加载时省略。 */
  envelope?: string;
}
export interface InstructionOverride {
  /** 仅用于预演本级新建或追加。文件名须为实际指令候选。 */
  fileName: string;
  content: Uint8Array;
}
export type InspectInstructions = (
  root: string,
  options?: { overrideStart?: InstructionOverride; signal?: AbortSignal; startOnly?: boolean; worktreeRoot?: string },
) => Promise<InstructionInspection>;
export type InstructionReceipt = (
  part: { type: "text"; text: string },
  report: InstructionReport,
) => void;
