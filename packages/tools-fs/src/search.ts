import { readChecked } from "./checked-file";
import path from "node:path";
import { matchGlob } from "@innocenceharness/harness-permissions";
import { PATH_DESCRIPTION, requireString, walkFiles } from "./paths";
import { createPathBinding, searchCandidate, verifyTarget, type FileTarget } from "./path-binding";
import { engineGrep, engineList, findEngine, type EngineMatch } from "./search-engines";
import type { FsPluginConfig } from "./config";
import type { Tool, ToolContext } from "@innocenceharness/harness-tools";

const FILE_LIMIT = 500;
const MATCH_LIMIT = 200;

type SearchEngineMode = NonNullable<FsPluginConfig["searchEngine"]>;

function listWorkspaceFiles(base: FileTarget): string[] {
  verifyTarget(base);
  const files: string[] = [];
  walkFiles(base.root, base.absolute, files, FILE_LIMIT);
  return files;
}

/**
 * 外部引擎失败时回退纯 Node 扫描；用户中止不是失败，直接上抛交还给
 * 执行器按中止语义收尾。"builtin" 模式（enhancedFindGrep 关闭）从不探测
 * 外部引擎，直接回落内置 Node 扫描。
 */
async function withEngineFallback<T>(
  ctx: ToolContext,
  capability: "grep" | "list",
  mode: SearchEngineMode,
  base: FileTarget,
  run: (engine: NonNullable<Awaited<ReturnType<typeof findEngine>>>) => Promise<T>,
): Promise<T | undefined> {
  if (ctx.signal.aborted) return undefined;
  if (mode === "builtin") return undefined;
  const engine = await findEngine(capability);
  if (!engine) return undefined;
  verifyTarget(base);
  ctx.signal.throwIfAborted();
  try {
    return await run(engine);
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    ctx.log("warn", "search engine failed; falling back to node scan", err);
    return undefined;
  }
}

/** 命中行形状与纯 Node 路径完全一致：`文件:行号: 内容` + 截断披露。 */
function formatGrepHits(matches: EngineMatch[], total: number, truncated: boolean): string {
  if (total === 0) return "没有匹配行。";
  const shown = matches
    .slice(0, MATCH_LIMIT)
    .map((m) => `${m.file}:${m.line}: ${m.text.trim().slice(0, 200)}`);
  let disclosure = "";
  if (total > MATCH_LIMIT) {
    disclosure = `\n[命中已截断：展示前 ${MATCH_LIMIT} 条 / 共 ${total} 条命中]`;
  } else if (truncated) {
    disclosure = `\n[命中已截断：展示前 ${matches.length} 条 / 结果超出读取上限]`;
  }
  return shown.join("\n") + disclosure;
}

function formatGlobHits(hits: string[]): string {
  if (hits.length === 0) return "没有匹配的文件。";
  return (
    hits.join("\n") + (hits.length >= FILE_LIMIT ? `\n[已达 ${FILE_LIMIT} 条上限]` : "")
  );
}

function searchBinding() {
  const binding = createPathBinding();
  const directory = (args: Record<string, unknown>) => typeof args.path === "string" && args.path ? args.path : ".";
  return {
    resource(args: Record<string, unknown>, ctx: ToolContext) {
      return { action: "read", kind: "search", ...binding.permission(ctx, directory(args)) } as const;
    },
    location(args: Record<string, unknown>, ctx: ToolContext) {
      return binding.execute(ctx, directory(args));
    },
  };
}

/** Find files by glob pattern, e.g. `src` + double-star + `.ts`. */
export function createGlobTool(config: FsPluginConfig = {}): Tool {
  const search = searchBinding();
  const mode: SearchEngineMode = config.searchEngine === "builtin" ? "builtin" : "auto";
  return {
    name: "Glob",
    description: "Find workspace files with a glob pattern and return their relative paths.",
    readOnly: true,
    sideEffect: "none",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", minLength: 1, description: "A glob pattern supporting **, *, ? and {a,b}." },
        path: { type: "string", description: "Optional search directory. " + PATH_DESCRIPTION },
      },
      required: ["pattern"],
    },
    async validateArgs(args) {
      requireString(args, "pattern");
    },
    permissionResource: search.resource,
    async execute(args, ctx: ToolContext) {
      const pattern = requireString(args, "pattern");
      const base = search.location(args, ctx);
      const engineHits = await withEngineFallback(ctx, "list", mode, base, (engine) =>
        engineList(engine, { root: base.root, subDir: base.relative, signal: ctx.signal }),
      );
      if (engineHits) {
        verifyTarget(base);
        return {
          content: formatGlobHits(engineHits.filter((f) => matchGlob(pattern, f)).slice(0, FILE_LIMIT)),
        };
      }
      const files = listWorkspaceFiles(base);
      const hits = files.filter((f) => matchGlob(pattern, f));
      return { content: formatGlobHits(hits) };
    },
  };
}

/** Regex search across workspace files, `file:line: text` output. */
export function createGrepTool(config: FsPluginConfig = {}): Tool {
  const search = searchBinding();
  const mode: SearchEngineMode = config.searchEngine === "builtin" ? "builtin" : "auto";
  return {
    name: "Grep",
    description: "Search workspace files with a regular expression. Return each matching file, line number and text.",
    readOnly: true,
    sideEffect: "none",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", minLength: 1, description: "A regular expression." },
        glob: { type: "string", description: "Optional filename filter, for example *.ts." },
        path: { type: "string", description: "Optional search directory. " + PATH_DESCRIPTION },
      },
      required: ["pattern"],
    },
    async validateArgs(args) {
      requireString(args, "pattern");
    },
    permissionResource: search.resource,
    async execute(args, ctx: ToolContext) {
      const pattern = requireString(args, "pattern");
      let regex: RegExp;
      try {
        regex = new RegExp(pattern, "u");
      } catch (err) {
        throw new Error(`无效正则：${err instanceof Error ? err.message : err}`);
      }
      const globFilter = typeof args.glob === "string" ? args.glob : undefined;
      const base = search.location(args, ctx);
      const engineHits = await withEngineFallback(ctx, "grep", mode, base, (engine) =>
        engineGrep(engine, {
          root: base.root,
          pattern,
          glob: globFilter,
          subDir: base.relative,
          signal: ctx.signal,
        }),
      );
      if (engineHits) {
        verifyTarget(base);
        return {
          content: formatGrepHits(engineHits.matches, engineHits.matches.length, engineHits.truncated),
        };
      }

      const files = listWorkspaceFiles(base);
      const matches: EngineMatch[] = [];
      let totalHits = 0;
      for (const rel of files) {
        if (globFilter && !matchGlob(globFilter, path.posix.basename(rel))) continue;
        let content: string;
        try {
          const candidate = searchCandidate(base, rel);
          if (candidate.info!.size > 2_000_000n) continue;
          content = await readChecked(candidate, ctx.signal, handle =>
            handle.readFile({ encoding: "utf8", signal: ctx.signal }));
        } catch {
          ctx.signal.throwIfAborted();
          continue;
        }
        const lines = content.split("\n");
        // 统计完整命中数以披露截断（展示前 N / 共 M），展示列表仍止于上限。
        for (let i = 0; i < lines.length; i++) {
          if (regex.test(lines[i])) {
            totalHits++;
            if (matches.length < MATCH_LIMIT) {
              matches.push({ file: rel, line: i + 1, text: lines[i] });
            }
          }
        }
      }
      return { content: formatGrepHits(matches, totalHits, false) };
    },
  };
}

/** Zero-config search tools（默认 "auto"：探测外部引擎，失败回退 Node 扫描）。 */
export const globTool: Tool = createGlobTool();
export const grepTool: Tool = createGrepTool();
