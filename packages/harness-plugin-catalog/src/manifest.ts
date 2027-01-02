import path from "node:path";
import { exists, json, record, safePath } from "./files";

export const manifestCandidates = [".codex-plugin/plugin.json", ".claude-plugin/plugin.json", "plugin.json"] as const;

export interface ManifestSelection {
  chosen: string;
  candidates: string[];
  ignored: string[];
  manifest: Record<string, unknown>;
}

/** 仅采用优先级最高的现存清单；其余清单只报告，不与选中项合并。 */
export async function resolveManifest(root: string): Promise<ManifestSelection | undefined> {
  const candidates: string[] = [];
  for (const file of manifestCandidates) {
    if (await exists(path.join(root, file))) candidates.push(file);
  }
  const chosen = candidates[0];
  if (!chosen) return undefined;
  return {
    chosen,
    candidates,
    ignored: candidates.slice(1),
    manifest: record(await json(await safePath(root, chosen))),
  };
}
