import { appendText, type ChatAutomationStartedEvent, type ChatCompletionMetadata, type ChatMessage, type MessagePart, type ToolResultPart } from "../../../shared/ipc";
import { validToolId } from "../../../shared/toolIdentity";

export interface TerminalReply {
  completion?: ChatCompletionMetadata;
  error?: string;
}

export function insertAutomation(messages: ChatMessage[], event: ChatAutomationStartedEvent) {
  const prompt = messages.find((message) => message.id === event.prompt.id);
  const assistant = messages.find((message) => message.id === event.assistant.id);
  if (prompt && assistant) return messages;
  const next = messages.filter((message) => message !== prompt && message !== assistant);
  // 本地可能还没收到排在前面的助手占位，超出范围时追加到末尾。
  next.splice(Math.max(0, event.index), 0, prompt ?? event.prompt, assistant ?? event.assistant);
  // 前台首个增量可能晚于下一次输入。仅排列已有消息，宿主尚未见到的草稿保留原顺序。
  if (event.messageOrder?.length) {
    const rank = new Map(event.messageOrder.map((id, index) => [id, index]));
    const end = event.messageOrder.length;
    next.sort((a, b) => (rank.get(a.id) ?? end) - (rank.get(b.id) ?? end));
  }
  return next;
}

function samePart(saved: MessagePart, incoming: MessagePart, position: "first" | "middle" | "last") {
  if ((saved.type === "text" || saved.type === "thinking") && saved.type === incoming.type) {
    if (position === "first") return saved.text.endsWith(incoming.text);
    if (position === "last") return incoming.text.startsWith(saved.text);
    return saved.text === incoming.text;
  }
  if (saved.type === "toolCall" && incoming.type === "toolCall") {
    return saved.id === incoming.id && saved.invocationId === incoming.invocationId;
  }
  return saved.type === "toolResult" && incoming.type === "toolResult"
    && saved.toolCallId === incoming.toolCallId && saved.invocationId === incoming.invocationId;
}

/** 快照末尾可能已经包含实况开头的若干片段。有歧义的重复文本在结束时核对。 */
function mergeParts(saved: MessagePart[], live: MessagePart[]) {
  const first = live[0];
  const last = saved.at(-1);
  if (!first || !last) return first ? live : saved;
  for (let start = Math.max(0, saved.length - live.length); start < saved.length; start++) {
    if (!samePart(saved[start]!, first, "first")) continue;
    if (!saved.slice(start + 1).every((part, i, tail) =>
      samePart(part, live[i + 1]!, i === tail.length - 1 ? "last" : "middle"))) continue;
    const keep = first.type === "text" || first.type === "thinking" ? 1 : 0;
    return [...saved.slice(0, start + keep), ...live.slice(keep)];
  }
  if ((last.type === "text" || last.type === "thinking") && first.type === last.type) {
    // 一段实况可能由多个增量合并而成，快照只含其中一部分。限制重叠查找，避免反复扫描长文。
    let overlap = first.text.startsWith(last.text) ? last.text.length : Math.min(last.text.length, first.text.length, 4096);
    while (overlap && !last.text.endsWith(first.text.slice(0, overlap))) overlap--;
    const text = last.text + first.text.slice(overlap);
    return [...saved.slice(0, -1), { ...first, text }, ...live.slice(1)];
  }
  return [...saved, ...live];
}

function resultKey(part: MessagePart) {
  return part.type === "toolResult" && validToolId(part.toolCallId) && validToolId(part.invocationId)
    ? JSON.stringify([part.toolCallId, part.invocationId]) : undefined;
}

function uniqueResults(parts: MessagePart[]) {
  const results = new Map<string, ToolResultPart | null>();
  for (const part of parts) {
    const key = resultKey(part);
    if (key && part.type === "toolResult") results.set(key, results.has(key) ? null : part);
  }
  return results;
}

/** 预审只存在于实时事件中。仅在两侧编号都唯一时附回同一次调用，不能按数组下标猜测。 */
function withPrechecks(parts: MessagePart[], live: MessagePart[]) {
  if (!live.some((part) => part.type === "toolResult" && part.precheck)) return parts;
  const saved = uniqueResults(parts);
  const observed = uniqueResults(live);
  return parts.map((part) => {
    const key = resultKey(part);
    const precheck = key && saved.get(key) === part ? observed.get(key)?.precheck : undefined;
    return precheck ? { ...part, precheck } : part;
  });
}

export function confirmedParts(live: ChatMessage, final: ChatMessage, error?: string) {
  const parts = withPrechecks(final.parts, live.parts);
  return error === undefined ? parts : appendText(parts, `\n\n⚠ ${error}`);
}

/** 订阅时已经在运行的回复可能只收到最后的增量，优先使用宿主完整正文。 */
function finalizeReply(saved: ChatMessage, live: ChatMessage | undefined, terminal: TerminalReply) {
  const notice = terminal.error === undefined ? undefined : `\n\n⚠ ${terminal.error}`;
  let parts = live ? withPrechecks(saved.parts, live.parts) : saved.parts;
  if (live?.parts.length && (saved.streaming || !parts.length)) {
    const last = live.parts.at(-1);
    const body = notice && last?.type === "text" && last.text.endsWith(notice)
      ? appendText(live.parts.slice(0, -1), last.text.slice(0, -notice.length)) : live.parts;
    parts = mergeParts(parts, body);
  }
  if (notice) {
    const last = parts.at(-1);
    if (last?.type !== "text" || !last.text.endsWith(notice)) parts = appendText(parts, notice);
  }
  return {
    ...saved, parts, streaming: false,
    ...(terminal.completion ? { completion: terminal.completion } : {}),
    ...(notice ? { streamFailed: true } : {}),
  };
}

/** 历史查询可能早于手动运行，回包却晚于首个增量甚至完成事件。 */
export function mergeLiveReplies(
  history: ChatMessage[], live: ChatMessage[], starts: ChatAutomationStartedEvent[], ended?: ReadonlyMap<string, TerminalReply>,
  progress?: ReadonlySet<string>,
) {
  if (!starts.length && !ended?.size && !progress?.size) return history;
  const automated = new Set(starts.flatMap(({ prompt, assistant }) => [prompt.id, assistant.id]));
  const known = new Set(history.map((message) => message.id));
  const local = new Map(live.map((message) => [message.id, message]));
  let messages = starts.length ? [...history, ...live.filter((message) => !known.has(message.id) && !automated.has(message.id))] : history;
  for (const event of starts) messages = insertAutomation(messages, event);
  return messages.map((saved) => {
    const current = local.get(saved.id);
    const terminal = ended?.get(saved.id);
    if (terminal && saved.role === "assistant") return finalizeReply(saved, current, terminal);
    if (!current) return saved;
    if (progress?.has(saved.id)) return { ...saved, parts: mergeParts(saved.parts, current.parts) };
    if (starts.length && current.role === "user") return current;
    if (!automated.has(saved.id)) return saved;
    // 回读若已经带有完整回复，不能用尚未收到正文的本地占位将其覆盖。
    if (current.streaming && (!current.parts.length || saved.completion || saved.streaming === false)) return saved;
    return current;
  });
}
