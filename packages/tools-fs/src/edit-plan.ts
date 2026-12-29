import {
  detectLineEndings, findEditMatch, normalizeLineEndings, normalizeReplacementForMatch, preserveQuoteStyle,
  type EditMatchResult,
} from "./edit-matchers";
import { requireString } from "./paths";

type EditResult =
  | { status: "matched"; next: string; count: number; lineEndings: "LF" | "CRLF" }
  | { status: "not_found"; content: string }
  | Extract<EditMatchResult, { status: "ambiguous" }>
  | { status: "multiple"; content: string; actualOldString: string; count: number };

export function editInput(args: Readonly<Record<string, unknown>>) {
  return {
    oldString: normalizeLineEndings(requireString(args, "old_string")),
    requestedNewString: normalizeLineEndings(requireString(args, "new_string")),
    replaceAll: args.replace_all === true,
  };
}

/** 真实执行与审批预演共用匹配、计数、引号和行尾处理。失败诊断仍由实际工具负责。 */
export function planEdit(
  raw: string, { oldString, requestedNewString, replaceAll }: ReturnType<typeof editInput>,
  previewBytes?: number,
): EditResult {
  const content = normalizeLineEndings(raw);
  const match = findEditMatch({ content, search: oldString, replaceAll, preview: previewBytes !== undefined });
  if (match.status === "ambiguous") return match;
  if (match.status === "not_found" || !match.actualString) return { status: "not_found", content };
  const actualOldString = match.actualString;
  const count = content.split(actualOldString).length - 1;
  if (count > 1 && !replaceAll) return { status: "multiple", content, actualOldString, count };

  const normalizedNewString = normalizeReplacementForMatch(match.strategy, requestedNewString);
  const actualNewString = preserveQuoteStyle(oldString, actualOldString, normalizedNewString);
  // 多处替换可能在生成结果时就超出内存。先校验仅替换部分的字节下界，再由预演检查完整结果。
  if (previewBytes !== undefined && Buffer.byteLength(actualNewString) * count > previewBytes) {
    throw new RangeError("Edit exceeds preview limit");
  }
  const normalizedNext = applyEditToContent(content, actualOldString, actualNewString, replaceAll);
  const lineEndings = detectLineEndings(raw);
  const next = lineEndings === "CRLF" ? normalizedNext.replaceAll("\n", "\r\n") : normalizedNext;
  return { status: "matched", next, lineEndings, count };
}

/** 保留原有删除时的末尾换行处理。公开工具的必填参数校验仍不接受空字符串。 */
function applyEditToContent(content: string, oldString: string, newString: string, replaceAll: boolean): string {
  const search = newString === "" && !oldString.endsWith("\n") && content.includes(oldString + "\n")
    ? oldString + "\n" : oldString;
  // 用函数替换，避免把 $$、$& 等字面量当成替换指令。
  return replaceAll ? content.replaceAll(search, () => newString) : content.replace(search, () => newString);
}
