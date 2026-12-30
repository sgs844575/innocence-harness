import { vi } from "vitest";
import type { InstructionReport } from "@innocenceharness/plugin-instructions/inspection";
import type { InstructionImportPreview, InstructionView, WorkspaceInstructionsApi } from "../../../../../shared/workspaceInstructionsIpc";

export const chat = { sessionId: "studio-7F2A", createdAt: 11, project: "studio", title: "Release" };
export const second = { sessionId: "other-8F2A", createdAt: 12, project: "other", title: "Release" };
export const ref = { sessionId: chat.sessionId, createdAt: chat.createdAt };
export const report: InstructionReport = {
  root: "D:/studio/apps/search", boundary: "repo", limit: 102400, used: 81920,
  layers: [
    {
      directory: "D:/studio/apps/search", fileName: "AgEnTs.MD", state: "included", bytes: 71680, used: 71680,
      candidates: [
        { name: "AGENTS.md", reason: "selected" }, { name: "agents.md", reason: "alias" },
        { name: "AGENT.md", reason: "lower" }, { name: "agent.md", reason: "missing" },
      ],
    },
    { directory: "D:/studio/apps", fileName: "AGENT.md", state: "skipped", bytes: 40960, used: 0, candidates: [] },
    { directory: "D:/studio", fileName: "AGENTS.md", state: "included", bytes: 10240, used: 10240, candidates: [] },
  ],
};
export const actual = { state: "actual", rootKind: "bound", report } satisfies InstructionView;
export const preview = { state: "preview", rootKind: "bound", report, previewId: "view-1" } satisfies InstructionView;
export const source = { id: "opaque-source", name: "docs/team.rules" };
export const proposal: InstructionImportPreview = {
  ticket: "one-use", source: "D:/studio/apps/search/docs/team.rules", destination: "D:/studio/apps/search/AgEnTs.MD",
  operation: "append", priorLines: 12, context: [{ text: "Already kept", ending: "CRLF" }],
  additions: [{ text: "<note>", ending: "LF" }, { text: "new", ending: "none" }],
  addedBytes: 10, includedBytes: 10, before: 81920, after: 81930, limit: 102400, truncated: 0, lost: [],
};

export function setup() {
  const api = {
    instructionSessions: vi.fn<WorkspaceInstructionsApi["instructionSessions"]>().mockResolvedValue([chat, second]),
    readInstructions: vi.fn<WorkspaceInstructionsApi["readInstructions"]>().mockImplementation(
      async (_, mode) => mode === "actual" ? actual : preview),
    instructionSources: vi.fn<WorkspaceInstructionsApi["instructionSources"]>().mockResolvedValue({
      ok: true, value: { files: [source], truncated: false },
    }),
    pickInstructionFile: vi.fn<WorkspaceInstructionsApi["pickInstructionFile"]>().mockResolvedValue({ ok: true, value: null }),
    previewInstructionImport: vi.fn<WorkspaceInstructionsApi["previewInstructionImport"]>().mockResolvedValue({
      ok: true, value: proposal,
    }),
    decideInstructionImport: vi.fn<WorkspaceInstructionsApi["decideInstructionImport"]>().mockResolvedValue({ ok: true, value: null }),
  };
  return api;
}

export function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
