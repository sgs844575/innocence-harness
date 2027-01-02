import { memo, useMemo, type ComponentProps } from "react";
import type { ChatMessage } from "../../../../shared/ipc";
import { MessageItem } from "../MessageItem";
import { useFileWriteTarget } from "../../state/fileWrites";
import { buildToolRows } from "./toolRows";
import type { projectChatCost } from "./costPresentation";
import type { StreamDisplayOptions } from "./toolGrouping";

type RowProps = ComponentProps<typeof MessageItem>;
type Props = Pick<RowProps, "t" | "code" | "onOpenSubagent" | "onOpenFile" | "onReviewTurn" | "onEditCost"
  | "onForkMessage" | "forkPending" | "onContinue" | "assistantRef"> & {
  sessionId?: string;
  searchHit?: RowProps["searchHit"];
  messages: readonly ChatMessage[];
  base: StreamDisplayOptions;
  pending?: StreamDisplayOptions;
  linkedId?: string;
  byMessage?: ReturnType<typeof projectChatCost>["byMessage"];
  streaming?: boolean;
  onEditResend?: (messageId: string, text: string) => void | Promise<void>;
  editModel?: RowProps["editModel"];
};

const Row = memo(MessageItem);

/** 保留真实消息节点和键。按消息传入开关、归焦、费用及操作，流中只更新真正变化的行。 */
export const TimelineMessages = memo(function TimelineMessages({
  sessionId, messages, t, code, base, pending, streaming, linkedId, assistantRef, byMessage, searchHit,
  onEditResend, editModel, onContinue, onForkMessage, forkPending, onReviewTurn, onEditCost, onOpenSubagent, onOpenFile,
}: Props) {
  const write = useFileWriteTarget();
  const target = useMemo(() => {
    if (searchHit || !write || write.childId || write.sessionId !== sessionId) return;
    let found: RowProps["toolTarget"];
    for (const message of messages) {
      if (message.role !== "assistant" || !message.parts.some((part) =>
        part.type === "toolCall" && part.invocationId === write.invocationId)) continue;
      const rows = buildToolRows(message.parts, message.streaming).filter((row) => row.invocationId === write.invocationId);
      if (found || rows.length !== 1 || !rows[0]?.rowKey) return;
      found = { messageId: message.id, rowKey: rows[0].rowKey, sequence: write.sequence, returnToConflict: write.returning };
    }
    return found;
  }, [write, sessionId, messages, searchHit]);
  let editable: ChatMessage | undefined;
  if (!streaming && onEditResend) {
    for (let index = messages.length - 1; index >= 0; index--) {
      if (messages[index]!.role === "user") { editable = messages[index]; break; }
    }
  }
  const edit = useMemo(() => editable && onEditResend
    ? (text: string) => onEditResend(editable.id, text) : undefined, [editable, onEditResend]);
  let completed = 0;
  return messages.map((message, index) => {
    const hit = index === searchHit?.messageIndex ? searchHit : undefined;
    const key = JSON.stringify([sessionId, message.id]);
    if (message.role === "user") {
      return <Row key={key} message={message} t={t} onForkMessage={onForkMessage} searchHit={hit}
        forkRunning={onForkMessage && streaming} forkPending={forkPending}
        canEdit={message === editable} editModel={message === editable ? editModel : undefined}
        onEditSend={message === editable ? edit : undefined} />;
    }
    const estimate = byMessage?.get(message.id);
    const last = message === messages.at(-1);
    return <Row key={key} message={message} t={t} code={code} searchHit={hit}
      toolTarget={target?.messageId === message.id ? target : undefined}
      stream={pending?.pendingByMessage?.has(message.id) ? pending : base}
      assistantRef={linkedId === message.id ? assistantRef : undefined}
      reviewNumber={!message.streaming && onReviewTurn ? ++completed : undefined}
      onReviewTurn={onReviewTurn}
      continuable={last && !!onContinue}
      onContinue={last ? onContinue : undefined}
      cost={estimate?.cost} unavailableReason={estimate?.unavailableReason} onEditCost={onEditCost}
      onOpenSubagent={onOpenSubagent} onOpenFile={onOpenFile} />;
  });
});
