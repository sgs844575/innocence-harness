import type { Message } from "@innocenceharness/harness-session";

/**
 * One parked steer input: the canonical user message plus opaque host context
 * (the runtime's send request). The loop never interprets `data`; it
 * travels untouched so the host can recover its request when the run settles
 * before draining the entry.
 */
export interface PendingInput {
  message: Message;
  data?: unknown;
  /** 仅在轮顶确实准备并入历史时调用。成功表示这条输入已经被持久接收。 */
  beforeAppend?(message: Message): Promise<boolean>;
}

/**
 * Per-route-session steer mailbox. While a run is active the host pushes user
 * messages (interactionMode "steer"); the loop drains the mailbox at every
 * turn top — after the previous turn's inflight tools settled, before the
 * next model step — and injects each entry as its own user turn. Whatever
 * remains when the run ends belongs to the host again (it becomes an ordinary
 * queued follow-up run). The mailbox carries no run state of its own, so one
 * mailbox can be shared by the session builds of one route.
 */
export interface PendingInputMailbox {
  push(message: Message, data?: unknown, beforeAppend?: PendingInput["beforeAppend"]): void;
  /** 逐项移出，等待期间若停止，其余尚未尝试的输入仍可由宿主接管。 */
  take?(): PendingInput | undefined;
  /** Removes and returns every parked entry, in push order. */
  drain(): PendingInput[];
  size(): number;
}

export function createPendingInputMailbox(): PendingInputMailbox {
  const entries: PendingInput[] = [];
  return {
    push(message, data, beforeAppend) {
      entries.push({ message, ...(data !== undefined && { data }), ...(beforeAppend && { beforeAppend }) });
    },
    take: () => entries.shift(),
    drain() {
      return entries.splice(0);
    },
    size() {
      return entries.length;
    },
  };
}

function* currentBatch(mailbox: PendingInputMailbox) {
  if (!mailbox.take) {
    yield* mailbox.drain();
    return;
  }
  // 本批以轮顶的长度为准，等待期间新到的插话留给下一步。
  for (let remaining = mailbox.size(); remaining > 0; remaining--) {
    const entry = mailbox.take();
    if (!entry) return;
    yield entry;
  }
}

export async function appendPendingInputs(history: Message[], mailbox: PendingInputMailbox, signal?: AbortSignal) {
  for (const entry of currentBatch(mailbox)) {
    const message: Message = { role: "user", parts: [...entry.message.parts] };
    let accepted = !entry.beforeAppend;
    if (entry.beforeAppend) {
      try {
        accepted = await entry.beforeAppend(message) === true;
      } catch {
        // 未获确认的消息不进入本轮，也不能在轮末自动升级为一次新发送。
      }
    }
    // 已落盘的项即使恰好遇到停止也要同步历史，调用模型前另行检查中止状态。
    if (accepted) history.push(message);
    if (signal?.aborted) break;
  }
}
