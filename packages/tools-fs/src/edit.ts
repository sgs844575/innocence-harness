import { PATH_DESCRIPTION, requireString, workspaceTarget } from "./paths";
import { createPathBinding, type FileTarget } from "./path-binding";
import { readChecked } from "./checked-file";
import { editInput, planEdit } from "./edit-plan";
import { readContextKey, readSignature, type ReadFileRegistry } from "./read-state";
import { writeObserved } from "./observed-write";
import type { FsPluginConfig } from "./config";
import type { Tool, ToolContext } from "@innocenceharness/harness-tools";

/** Exact-string replacement with tolerance matching: matching happens on the
 *  LF-normalized text (CRLF never breaks old_string), a strategy chain
 *  absorbs the usual copy artifacts (Read line-number prefixes, literal
 *  escapes, curly quotes, indentation drift), and the file's dominant line
 *  ending style is preserved on write-back. The session's read-state
 *  registry (same instance the Read tool records into) lets a not-found
 *  failure say the truth: when the file changed on disk since the model's
 *  last read, the stale read is the diagnosis — not imaginary whitespace. */
export function createEditTool(registry?: ReadFileRegistry, config: FsPluginConfig = {}): Tool {
  const binding = createPathBinding(true);
  return {
    name: "Edit",
    description:
      "Replace non-empty text in a file. Use Read first to identify a unique match. " +
      "Matching tolerates line numbers, indentation and common copy artifacts, and preserves the dominant line endings.",
    readOnly: false,
    sideEffect: "paths",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: PATH_DESCRIPTION },
        old_string: { type: "string", minLength: 1, description: "Non-empty source text including indentation. Use a unique match unless replacing all occurrences." },
        new_string: { type: "string", minLength: 1, description: "Non-empty replacement text." },
        replace_all: { type: "boolean", description: "Replace all occurrences. Defaults to false." },
      },
      required: ["path", "old_string", "new_string"],
    },
    async validateArgs(args) {
      requireString(args, "path");
      requireString(args, "old_string");
      requireString(args, "new_string");
    },
    permissionResource(args, ctx: ToolContext) {
      return {
        action: "write",
        kind: "path",
        ...binding.permission(ctx, requireString(args, "path")),
      };
    },
    async execute(args, ctx: ToolContext) {
      const displayPath = requireString(args, "path");
      const target = workspaceTarget(ctx.workspaceRoot, displayPath);
      const input = editInput(args);
      // 失败走 isError 结果而非抛出：loop 的 catch 兜底只保留通用文案，
      // 具体原因必须随结果文本进历史与聊天工具行。内容失配类失败必须
      // 引导模型先读原文再重试（带定位），而不是凭记忆盲改。
      const failure = (content: string) => ({ content, isError: true });
      const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

      let raw: string;
      let selected: FileTarget;
      try {
        selected = binding.execute(ctx, displayPath, target);
        raw = await readChecked(selected, ctx.signal, (file) => file.readFile({ encoding: "utf8", signal: ctx.signal }));
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        return failure(`读取文件失败：${errText(err)}；请先 Read 确认路径与文件状态`);
      }
      const match = planEdit(raw, input);
      if (match.status === "not_found") {
        // 过期读取优先诊断：文件在本会话上次读取后已被外部改动（并行会话/
        // 外部编辑器）时，模型手里的原文大概率整体过期——先告知重读基于
        // 当前内容重写编辑，而不是误导去核对并不存在的“缩进差异”。
        if (staleSinceLastRead(selected, ctx, registry)) {
          return failure(
            `old_string 未找到，且磁盘文件在你本会话上次读取之后已被修改（大小或修改时间不同）——` +
              `你依据的原文已过期，重试同样的摘录不会成功。` +
              `请重新 Read ${displayPath} 定位目标区段，基于当前内容重新给出 old_string 与 new_string。`,
          );
        }
        const near = nearestOccurrenceLine(match.content, input.oldString);
        if (near !== null) {
          const offset = Math.max(1, near - 5);
          return failure(
            `old_string 未找到，但第 ${near} 行附近有相似内容（缩进/空白可能不同）。` +
              `请先 Read ${displayPath}（offset=${offset}, limit=20）核对当前原文，再用精确原文重试；不要凭记忆连续重试。`,
          );
        }
        return failure(
          `old_string 未找到。请先 Read ${displayPath} 核对当前原文（含缩进与空行）后再重试；不要凭记忆连续重试。`,
        );
      }
      if (match.status === "ambiguous") {
        // 策略链命中多个不同候选：无法唯一定位，不猜。
        return failure(
          `old_string 经宽容匹配（${match.strategy}）命中 ${match.candidateCount} 个不同候选，无法唯一定位。` +
            `请先 Read ${displayPath} 核对原文，补充更多上下文使其唯一后重试。`,
        );
      }
      if (match.status === "multiple") {
        const lines = occurrenceLines(match.content, match.actualOldString).join(", ");
        return failure(
          `old_string 出现 ${match.count} 次（第 ${lines} 行）。请先 Read 对应区段，补充上下文使其唯一后重试；` +
            `确认要整体替换时才传 replace_all: true。`,
        );
      }

      const { next, count, lineEndings } = match;
      try {
        await writeObserved({
          source: "edit", target: selected.absolute, previous: raw, content: next, workspaceRoot: ctx.workspaceRoot, scope: ctx.scope,
        }, config.observeWrite, selected, ctx.signal);
      } catch (err) {
        if (ctx.signal.aborted) throw err;
        return failure(`写入文件失败：${errText(err)}`);
      }
      return {
        content: `已替换 ${input.replaceAll ? count : 1} 处：${displayPath}${lineEndings === "CRLF" ? "（保持 CRLF 行尾）" : ""}`,
      };
    },
  };
}

/** 1-based 行号数组：needle 在 haystack 中的每次出现所在行。 */
function occurrenceLines(haystack: string, needle: string): number[] {
  const lines: number[] = [];
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    lines.push(haystack.slice(0, index).split("\n").length);
    index = haystack.indexOf(needle, index + 1);
  }
  return lines;
}

/**
 * 未精确命中时的相似区段探测（失败结果的定位兜底）：先做空白归一（所有
 * 空白串折成单空格）的整体包含查找（最能代表目标区段），再退到
 * old_string 首个非空行的整行精确查找。返回 1-based 行号；无可信相似
 * 内容时返回 null。
 */
function nearestOccurrenceLine(haystack: string, oldString: string): number | null {
  const lines = haystack.split("\n");
  const collapsedStarts: number[] = [];
  let collapsed = "";
  for (const line of lines) {
    collapsedStarts.push(collapsed.length);
    const piece = line.trim();
    if (piece !== "") collapsed += (collapsed === "" ? "" : " ") + piece;
  }
  const needle = collapseWhitespace(oldString);
  if (needle !== "") {
    const at = collapsed.indexOf(needle);
    if (at !== -1) {
      for (let i = 0; i < lines.length; i += 1) {
        const start = collapsedStarts[i]!;
        const end = i + 1 < lines.length ? collapsedStarts[i + 1]! : collapsed.length + 1;
        if (at >= start && at < end) return i + 1;
      }
    }
  }
  const firstLine = oldString.split("\n").find((line) => line.trim() !== "");
  if (firstLine !== undefined) {
    const index = haystack.indexOf(firstLine);
    if (index !== -1) {
      return haystack.slice(0, index).split("\n").length;
    }
  }
  return null;
}

/** 折叠全部空白串为单个空格（两端去空）。 */
function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Zero-config Edit tool（默认：persisted args 正文全量保留）。 */
export const editTool: Tool = createEditTool();

/**
 * 过期读取判定：本会话上下文读过此文件、且当前磁盘签名与上次读取记录不同
 * （mtime 或 size 变化）→ true。注册表缺省（zero-config 实例）或无读取
 * 记录时不判定，走既有失败文案。
 */
function staleSinceLastRead(
  target: FileTarget,
  ctx: ToolContext,
  registry: ReadFileRegistry | undefined,
): boolean {
  const previous = registry?.lookup(target.physical, readContextKey(ctx.scope));
  if (!previous || !target.info) return false;
  const current = readSignature(target.info);
  return current.mtimeMs !== previous.signature.mtimeMs || current.size !== previous.signature.size;
}
