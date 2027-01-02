import type { ChatMessage } from "./ipc";

/** 与对话正文相同，以工具调用分段。思考和回执不截断前后相接的文字。
 * 在整段上匹配和隐藏敏感字段，避免拼接边界泄露半个字段。 */
export function searchSegments(message: ChatMessage) {
  const runs = new Map<number, string>();
  let first: number | undefined;
  for (const [index, part] of message.parts.entries()) {
    if (part.type === "toolCall") first = undefined;
    if (part.type !== "text") continue;
    if (message.role === "user" && part.text.trimStart().startsWith("<system-reminder>")) {
      first = undefined;
      continue;
    }
    first ??= index;
    runs.set(first, (runs.get(first) ?? "") + part.text);
  }
  return runs;
}
