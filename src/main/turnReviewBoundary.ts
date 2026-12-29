import fs from "node:fs/promises";
import path from "node:path";
import { isSafeRelativePath, type StoredTurnReview, type TurnReviewScope } from "@innocenceharness/task-workspace";
import { sessionScratchDir } from "./sessionScratch";
import { APP_DATA_ENTRIES, defaultDataRoot, ELECTRON_OWNED_DEBRIS } from "./userDataRoot";

export interface TurnReviewRoots {
  dataRoot(): string;
  cacheRoot?(): string;
}

type Scope = Pick<TurnReviewScope, "sessionId" | "workspaceRoot">;
const entries = [
  ...APP_DATA_ENTRIES, ...ELECTRON_OWNED_DEBRIS,
  "transcripts", "tmp", "workbench", "content", "auth-tokens", "plugin-catalog", "plugin-data", "automations.json.ownership",
  "plugins", "commands", "skills", "dsh", "cordis.yml", "config.json", "plugins.yml", "data-root.json", "window-state.json",
];
const reserved = new Set(entries.map((name) => name.toLowerCase()));

function absolute(value: string): string {
  if (!path.isAbsolute(value)) throw new Error("Invalid review root");
  return path.resolve(value);
}

/** 新增和已删除的文件可能不存在，先解析最近存在的父目录，保留余下的路径段。 */
async function physical(value: string): Promise<string> {
  let dir = absolute(value);
  const suffix: string[] = [];
  for (;;) {
    try {
      return path.join(await fs.realpath(dir), ...suffix);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(dir) === dir) throw error;
      suffix.unshift(path.basename(dir));
      dir = path.dirname(dir);
    }
  }
}

/** 同时处理盘符、大小写、扩展路径前缀，以及相似前缀但不同的目录名。 */
function within(root: string, target: string): string | undefined {
  const relative = path.relative(path.toNamespacedPath(root), path.toNamespacedPath(target));
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return undefined;
  return relative;
}

function managed(name: string): boolean {
  const entry = name.toLowerCase().replace(/[. ]+$/, "");
  return reserved.has(entry) || entry.startsWith(".session-delete.") ||
    (entry.endsWith(".tmp") && reserved.has(entry.slice(0, -4).replace(/\.[a-f0-9-]{36}$/, "")));
}

/** 数据项本身也可能为联接点。仅并行核实已知项，不遍历用户目录。 */
async function redirectedEntries(root: string): Promise<string[]> {
  const stat = (name: string) => fs.lstat(name).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  if (!await stat(root)) return [];
  const targets = await Promise.all(entries.map(async (name) => {
    const entry = path.join(root, name);
    return (await stat(entry))?.isSymbolicLink() ? physical(entry) : undefined;
  }));
  return targets.filter((entry) => entry !== undefined);
}

/** 单次检查共用根目录解析。切根、重新授权或写入完成后均须重新核对。 */
export async function turnReviewBoundary(roots: TurnReviewRoots, scope: Scope) {
  try {
    const workspace = absolute(scope.workspaceRoot);
    const home = defaultDataRoot();
    const data = absolute(roots.dataRoot());
    const cache = roots.cacheRoot && absolute(roots.cacheRoot());
    const [realWorkspace, realHome, realData, realCache] = await Promise.all([
      physical(workspace), physical(home), physical(data), cache && physical(cache),
    ]);
    const dataRoots = new Set([home, realHome, data, realData]);
    const redirects = (await Promise.all([...new Set([realHome, realData])].map(redirectedEntries))).flat();
    const scratch = sessionScratchDir(scope.sessionId);
    const expected = scratch && path.join(realHome, "tmp", scope.sessionId);
    const ownScratch = scratch && expected && within(expected, realWorkspace) === "" &&
      path.basename(realWorkspace) === scope.sessionId &&
      (within(scratch, workspace) === "" || within(expected, workspace) === "");

    function restricted(target: string): boolean {
      if ((cache && within(cache, target) !== undefined) ||
          (realCache && within(realCache, target) !== undefined)) return true;
      if (redirects.some((entry) => within(entry, target) !== undefined)) return true;
      for (const base of dataRoots) {
        const relative = within(base, target);
        if (relative === undefined) continue;
        if (relative === "") return true;
        const entry = relative.split(path.sep)[0];
        if (!managed(entry)) continue;
        if (ownScratch && entry.toLowerCase() === "tmp" &&
            (within(base, home) === "" || within(base, realHome) === "")) continue;
        return true;
      }
      return false;
    }

    if (restricted(workspace) || restricted(realWorkspace)) return;
    return {
      workspaceRoot: realWorkspace,
      async allows(relative: string) {
        if (!isSafeRelativePath(relative) || relative.includes(":")) return false;
        const target = path.join(workspace, ...relative.split("/"));
        const resolved = path.join(realWorkspace, ...relative.split("/"));
        if (restricted(target) || restricted(resolved)) return false;
        try {
          const actual = await physical(target);
          return within(realWorkspace, actual) !== undefined && !restricted(actual);
        } catch {
          return false;
        }
      },
    };
  } catch {
    return undefined;
  }
}

/** 旧历史可能早于边界检查。先删去受限项，再从内容库读取可展示的历史差异。 */
export async function filterTurnReview(roots: TurnReviewRoots, record: StoredTurnReview): Promise<StoredTurnReview> {
  if (!record.files.length) return record;
  const boundary = await turnReviewBoundary(roots, record);
  const files: StoredTurnReview["files"] = [];
  if (boundary) {
    for (const file of record.files) if (await boundary.allows(file.path)) files.push(file);
  }
  if (files.length === record.files.length) return record;
  const issues = new Set(record.issues);
  issues.add("ignored");
  if (record.files.some((file) => file.restoration === "uncertain")) issues.add("storage");
  return { ...record, files, issues: [...issues] };
}
