import fs from "node:fs/promises";
import path from "node:path";
import {
  classifySkillTools,
  validateSkillFile,
  type SkillLayerEntry,
  type ToolEnvironmentFacts,
} from "@innocenceharness/harness-skills";

export interface SkillScanRoot {
  dir: string;
  source: "project" | "user" | "command";
  /** 行 ID 的命名空间；同一扫描内必须唯一，默认使用 source。 */
  key?: string;
}

/**
 * Diagnostic counterpart of the loader scan: one layer per root, root order is
 * priority order, and blocked/disabled entries remain visible. Display paths
 * stay relative to their root; only the caller knows the absolute root.
 */
export async function scanSkillDiagnostics(
  roots: readonly SkillScanRoot[],
  facts?: ToolEnvironmentFacts,
): Promise<SkillLayerEntry[][]> {
  const layers: SkillLayerEntry[][] = [];
  for (const root of roots) {
    const layer: SkillLayerEntry[] = [];
    let entries: string[] = [];
    try {
      entries = await fs.readdir(root.dir);
    } catch {
      layers.push(layer); // missing dir is normal (no skills yet)
      continue;
    }
    for (const entry of entries) {
      const target = await fs.stat(path.join(root.dir, entry)).catch(() => null);
      if (!target) continue;
      const directory = target.isDirectory();
      if (!directory && path.extname(entry).toLowerCase() !== ".md") continue;
      const relativeFile = directory ? path.posix.join(entry, "SKILL.md") : entry;
      const rawPath = path.join(root.dir, directory ? path.join(entry, "SKILL.md") : entry);
      const disabled = Boolean(await fs.stat(path.join(root.dir, entry, ".disabled")).catch(() => null));
      const directEntry = await fs.lstat(path.join(root.dir, entry)).catch(() => null);
      const raw = await fs.readFile(rawPath, "utf8").catch(() => null);
      const entryName = directory ? entry : path.basename(entry, path.extname(entry));
      const { facts: skillFacts, diagnostics, loadable } = validateSkillFile({
        raw,
        entryName,
        kind: root.source === "command" ? "command" : directory ? "directory" : "file",
      });
      layer.push({
        id: `${root.key ?? root.source}:${relativeFile}`,
        name: skillFacts.name ?? entryName,
        description: skillFacts.description ?? "",
        source: root.source,
        file: relativeFile,
        enabled: !disabled,
        loadable,
        diagnostics,
        ...(skillFacts.compatibility !== undefined ? { compatibility: skillFacts.compatibility } : {}),
        ...(skillFacts.allowedTools !== undefined ? {
          allowedTools: facts
            ? classifySkillTools(skillFacts.allowedTools, facts)
            : skillFacts.allowedTools.map((name) => ({ name, availability: "unverified" as const })),
        } : {}),
        ...(root.source !== "command" && directory && directEntry?.isDirectory()
          && !directEntry.isSymbolicLink() && !entry.startsWith(".") && !/[/\\:]/.test(entry)
          && path.basename(entry) === entry && (await fs.lstat(rawPath).catch(() => null))?.isFile() ? { managedId: entry } : {}),
      });
    }
    layers.push(layer);
  }
  return layers;
}
