export interface WriteActor {
  invocationId: string;
  sessionId: string;
  createdAt: number;
  title: string;
  taskId?: string;
  routeId?: string;
  parentInvocationId?: string;
  childId?: string;
  agentName?: string;
  taskName?: string;
}
export interface WriteRecord {
  kind: "writing" | "busy" | "changed";
  relative: string;
  actor: WriteActor;
  owner?: WriteActor;
}
export interface WriteSnapshot {
  revision: number;
  records: WriteRecord[];
}
export interface FileWritesApi {
  fileWrites(): Promise<WriteSnapshot>;
  onFileWrites(listener: (snapshot: WriteSnapshot) => void): () => void;
  locateFileWrite(sessionId: string, invocationId: string): Promise<WriteActor | null>;
}
export const FileWriteChannels = {
  fileWrites: "file-writes:list", onFileWrites: "file-writes:changed", locateFileWrite: "file-writes:locate",
} as const;

/** 展示路径来自文件工具已核实的工作区相对名。拒绝绝对路径、控制字符和凭据片段。 */
export function writeDisplayPath(relative: string) {
  if (typeof relative !== "string" || relative.length > 4096 || /[\p{Cc}\p{Cf}:]/u.test(relative) ||
      /\b(?:auth|key|secret|password|credential|token|api[_-]?key)\s*=/iu.test(relative)) return;
  const name = relative.replaceAll("\\", "/");
  if (name.split("/").some(part => !part || part === "." || part === "..")) return;
  return name;
}
