import type { AttachmentPart, ContentRef, Message, MessagePart, ToolCallPart, ToolResultPart } from "@innocenceharness/harness-providers";
import type { ModelMessage } from "ai";

/** 解析后的附件内容片段（与 ai-sdk user content 形态一致）。 */
export type ResolvedAttachmentPiece =
  | { type: "text"; text: string }
  | { type: "image"; image: string; mediaType: string };

/**
 * 附件解析器：宿主注入（CAS 读取 + 模型能力门控）。文本表示恒可送；图像
 * 表示仅视觉模型可送（false/unknown 时宿主自行给替代文本说明）。无解析器
 * 时附件以显式省略注记送达（结构化输出等旁路请求不静默丢引用）。
 */
export type AttachmentResolver = (part: AttachmentPart, inputImage?: boolean) => Promise<ResolvedAttachmentPiece[]>;

function validImageRef(ref: ContentRef): boolean {
  return !!ref && typeof ref.key === "string" && /^sha256:[0-9a-f]{64}$/.test(ref.key)
    && typeof ref.mediaType === "string" && /^image\/(png|jpeg|webp|gif)$/.test(ref.mediaType)
    && Number.isSafeInteger(ref.byteLength) && ref.byteLength >= 0;
}

/** 仅组装模型请求时解析图片。工具结果在历史中仍然属于本轮，不增加用户轮次。 */
async function toolImagePieces(parts: readonly ToolResultPart[], resolve?: AttachmentResolver, inputImage?: boolean) {
  const pieces: ResolvedAttachmentPiece[] = [];
  for (const part of parts) {
    const ref = part.previewRef;
    if (inputImage === false && ((typeof ref?.mediaType === "string" && ref.mediaType.startsWith("image/")) ||
        (ref === undefined && part.images?.length))) {
      pieces.push({ type: "text", text: `[Image from tool call ${part.toolCallId} omitted: image input is disabled.]` });
      continue;
    }
    if (ref !== undefined) {
      // 引用优先。失败或损坏的引用不能借由旧版内联图片绕过解析器。
      if (part.isError || ref?.mediaType === "application/vnd.innocenceharness.preview+json") continue;
      const name = `tool call ${part.toolCallId}`;
      if (resolve && validImageRef(ref)) {
        try {
          const resolved = await resolve({
            type: "attachment", name, source: ref, representations: [{ kind: "image", content: ref }],
          });
          if (resolved.some((piece) => piece.type === "image")) {
            pieces.push({ type: "text", text: `Image from ${name}:` });
          }
          pieces.push(...resolved);
          continue;
        } catch {
          // 单张快照缺失时继续发送其余结果，避免此后的每次会话请求都失败。
        }
      }
      pieces.push({ type: "text", text: `[The image from ${name} is unavailable in this request.]` });
    } else {
      for (const image of part.images ?? []) {
        pieces.push({ type: "image", image: image.data, mediaType: image.mediaType });
      }
    }
  }
  return pieces;
}

/**
 * Maps canonical messages to runtime model messages without replaying thinking.
 * Attachment parts resolve through the optional host resolver, preserving the
 * original canonical order of text and attachment pieces (spec §8).
 */
export async function toSdkMessages(
  messages: readonly Message[],
  resolveAttachment?: AttachmentResolver,
  inputImage?: boolean,
): Promise<ModelMessage[]> {
  const mapped: ModelMessage[] = [];
  const resolve: AttachmentResolver | undefined = resolveAttachment && inputImage !== undefined
    ? async (part) => (await resolveAttachment(part, inputImage)).map((piece) =>
        piece.type === "image" && !inputImage
          ? { type: "text", text: `[Image attachment "${part.name}" omitted: image input is disabled.]` }
          : piece)
    : resolveAttachment;
  // 旧历史可能把同一步的结果拆成多条消息。先发完整的工具块，再送图像和用户内容。
  let calls: ToolCallPart[] = [];
  let rows: MessagePart[][] = [];
  const closeStep = async () => {
    if (!calls.length) return;
    const step = matchToolResults(calls, rows);
    for (const group of step) {
      mapped.push({ role: "tool", content: group.map(modelToolResult) });
    }
    const images = await toolImagePieces(step.flatMap((group) => group.map(({ result }) => result)), resolve, inputImage);
    if (images.length > 0) {
      if (images.some((piece) => piece.type === "image")) {
        images.push({ type: "text", text: "The image(s) above were returned by the tool calls in this turn." });
      }
      mapped.push({ role: "user", content: images });
    }
    for (const parts of rows) await appendUserContent(mapped, parts, resolve);
    calls = [];
    rows = [];
  };

  for (const message of messages) {
    if (message.role === "assistant") {
      await closeStep();
      const content = assistantContent(message.parts, calls);
      if (content.length > 0) mapped.push({ role: "assistant", content });
      continue;
    }
    const result = message.parts.find((part) => part.type === "toolResult");
    if (result) {
      if (!calls.length) throw new Error(`Tool result has no matching call: ${result.toolCallId}`);
      rows.push(message.parts);
      continue;
    }
    if (!message.parts.some((part) => part.type === "text" || part.type === "attachment")) continue;
    await closeStep();
    await appendUserContent(mapped, message.parts, resolve);
  }

  await closeStep();
  return mapped;
}

/** 保留用户文本与附件的相对顺序。无附件时沿用纯字符串，避免改变已有缓存前缀。 */
async function appendUserContent(mapped: ModelMessage[], parts: readonly MessagePart[], resolveAttachment?: AttachmentResolver) {
  const pieces: ResolvedAttachmentPiece[] = [];
  let textRun = "";
  const flushText = () => {
    if (textRun) pieces.push({ type: "text", text: textRun });
    textRun = "";
  };
  for (const part of parts) {
    if (part.type === "text") textRun += part.text;
    if (part.type === "attachment") {
      flushText();
      if (resolveAttachment) {
        pieces.push(...(await resolveAttachment(part)));
      } else {
        pieces.push({ type: "text", text: `[Attachment "${part.name}" is not included in this request.]` });
      }
    }
  }
  flushText();
  if (!pieces.length) return;
  if (pieces.length === 1 && pieces[0]!.type === "text") {
    if (pieces[0].text) mapped.push({ role: "user", content: pieces[0].text });
    return;
  }
  mapped.push({ role: "user", content: pieces });
}

function assistantContent(parts: readonly MessagePart[], calls: ToolCallPart[]) {
  const content: Array<
    | { type: "text"; text: string }
    | { type: "tool-call"; toolCallId: string; toolName: string; input: Record<string, unknown> }
  > = [];

  for (const part of parts) {
    if (part.type === "text" && part.text) {
      content.push({ type: "text", text: part.text });
    } else if (part.type === "toolCall") {
      calls.push(part);
      content.push({
        type: "tool-call",
        toolCallId: part.id,
        toolName: part.toolName,
        input: part.args,
      });
    }
  }
  return content;
}

interface Pair { call: ToolCallPart; result: ToolResultPart }

function validId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function invocation(part: ToolCallPart | ToolResultPart): string | undefined {
  if (!("invocationId" in part) || part.invocationId === undefined) return undefined;
  // 显式无效的编号不能降级为按顺序配对。
  return validId(part.invocationId) ? part.invocationId : "";
}

function hasLiveMetadata(part: ToolResultPart): boolean {
  return ("durationMs" in part && part.durationMs !== undefined)
    || ("precheck" in part && part.precheck !== undefined)
    || ("permissionSource" in part && part.permissionSource !== undefined)
    || ("permissionNoteStart" in part && part.permissionNoteStart !== undefined);
}

/** 实例编号只用于历史配对。完整的旧结果按调用顺序落盘，缺项重号时不猜测归属。 */
function matchToolResults(calls: ToolCallPart[], rows: MessagePart[][]): Pair[][] {
  type Entry = { result: ToolResultPart; row: number };
  type Slot = { call: ToolCallPart; entry?: Entry };
  type Group = Map<string | undefined, Slot | null>;
  const byId = new Map<string, Group>();
  const slots: Slot[] = calls.map((call) => ({ call }));
  const results: Entry[] = [];
  let ordered = true;
  for (const slot of slots) {
    const id = slot.call.id;
    const group: Group = byId.get(id) ?? new Map();
    byId.set(id, group);
    const key = invocation(slot.call);
    if (key !== undefined || !validId(id)) ordered = false;
    if (!validId(id) || key === "") continue;
    group.set(key, group.has(key) ? null : slot);
  }
  rows.forEach((parts, row) => {
    for (const result of parts) {
      if (result.type !== "toolResult") continue;
      const key = invocation(result);
      const entry = { result, row };
      results.push(entry);
      if (key !== undefined || !validId(result.toolCallId) || hasLiveMetadata(result)) ordered = false;
      if (!validId(result.toolCallId) || key === "") continue;
      const group = byId.get(result.toolCallId);
      if (!group) throw new Error(`Tool result has no matching call: ${result.toolCallId}`);
      const slot = group.get(key);
      if (!slot) continue;
      if (slot.entry) {
        // 同一实例出现多条结果，无法证明哪一条属于本次调用。
        delete slot.entry;
        group.set(key, null);
      } else {
        slot.entry = entry;
      }
    }
  });
  if (ordered && results.length === slots.length
    && results.every(({ result }, i) => result.toolCallId === slots[i]!.call.id)) {
    results.forEach((entry, i) => { slots[i]!.entry = entry; });
  }
  const groups: Pair[][] = [];
  let previousRow: number | undefined;
  for (const { call, entry } of slots) {
    if (!groups.length || previousRow !== entry?.row) groups.push([]);
    previousRow = entry?.row;
    groups.at(-1)!.push({ call, result: entry?.result ?? {
      type: "toolResult", toolCallId: call.id, isError: true,
      content: "No tool result was recorded. Execution status is unknown. Verify the current state before retrying any action with side effects.",
    } });
  }
  return groups;
}

function modelToolResult({ call, result }: Pair) {
  return {
    type: "tool-result" as const,
    toolCallId: call.id,
    toolName: call.toolName,
    output: result.isError
      ? ({ type: "error-text" as const, value: modelVisibleFailure(result.content) })
      : ({ type: "text" as const, value: modelVisibleSuccess(result.content) }),
  };
}

/**
 * Some model protocols carry a native error bit for tool results while others
 * flatten every result to plain text. Keep the native `error-text` distinction
 * above, and also put a compact status envelope in the model-visible value so
 * every provider gives the agent the same success/failure signal. On failures,
 * the tool result content is explicitly identified as the failure reason.
 */
function modelVisibleSuccess(content: string): string {
  return `Tool call status: succeeded\nTool output:\n${content}`;
}

function modelVisibleFailure(reason: string): string {
  return `Tool call status: failed\nFailure reason:\n${reason}`;
}
