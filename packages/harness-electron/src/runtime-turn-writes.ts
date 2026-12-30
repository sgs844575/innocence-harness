import type { ContextUsageSnapshot } from "@innocenceharness/harness-context-meter";
import type { TurnCompletion } from "@innocenceharness/harness-providers";
import type { Message } from "@innocenceharness/harness-session";
import type { RuntimeOptions, RuntimeSendRequest } from "./runtime-types";
import type { DecodedMessage } from "./transcript";
import { persistContextUsage, persistTurn, persistTurnDelta, persistTurnSnapshot } from "./turn-persistence";

interface ActiveTurn {
  workspaceRoot: string;
  signal: AbortSignal;
  current(): boolean;
}

type PendingInput = NonNullable<RuntimeSendRequest["pendingInput"]>;

/** 按回合跟踪写入。运行结束时的最后一次落盘可能晚于会话资源的释放。 */
export function createTurnWrites(
  options: RuntimeOptions,
  request: RuntimeSendRequest,
  routeId: string,
  history: Message[],
  active?: ActiveTurn,
) {
  const persistence = {
    persistDir: options.persistDir,
    fileFor: options.transcriptFileFor,
    log: (level: "warn", msg: string, data?: unknown) => options.hooks.log(level, msg, data),
  };
  const confirmed = (pending: PendingInput) => ({
    ...persistence,
    confirmInput: () => (!pending.current || pending.current() === true) && active?.current() === true && !active.signal.aborted,
  });
  const turn = { sessionId: request.sessionId, turnId: request.messageId, routeId };
  const record = options.inputRecord;
  function snapshot(message: DecodedMessage, appended = true): DecodedMessage {
    if (!record) return message;
    const { type } = record;
    const parts = message.parts.filter(part => part.type !== type);
    const preservedParts = message.preservedParts?.filter(part => part.type !== type) ?? [];
    if (appended && message.role === "user") {
      try {
        const metadata = record.receipt({ ...turn, taskId: request.taskId }, { role: "user", parts });
        if (metadata) preservedParts.push({ ...metadata, type });
      } catch { /* 观察端不可用时仍保存原输入。 */ }
    }
    if (parts.length === message.parts.length && !message.preservedParts && !preservedParts.length) return message;
    return { ...message, parts, preservedParts };
  }
  // 压缩会原地替换历史前缀。独立保存本轮新增消息的引用，落盘游标不随模型窗口移动。
  const messages: Message[] = [];
  let originalPrompt: Message | undefined;
  let observed = history.length;
  let cursor = 0;
  function capture() {
    while (observed < history.length) messages.push(history[observed++]!);
  }
  let snapshotWritten = false;
  let checkTail = false;
  let seq = 0;
  let flushChain: Promise<unknown> = Promise.resolve();
  const meters = new Set<Promise<void>>();
  let settle!: () => void;
  const done = new Promise<void>((resolve) => { settle = resolve; });

  function enqueue<T>(run: () => Promise<T>): Promise<T> {
    const operation = flushChain.then(run, run);
    flushChain = operation;
    return operation;
  }

  // 首个边界或上次失败后用整轮快照补齐。待确认的插话仅加入本次写入副本。
  async function flush(completion?: TurnCompletion, steer?: { message: Message; pending: PendingInput }): Promise<boolean> {
    capture();
    const batch = messages.slice(snapshotWritten ? cursor : 0).map(message => snapshot(message));
    if (steer) batch.push(snapshot(steer.message, false));
    if (!batch.length && !completion) return false;
    const committed = messages.length + (steer ? 1 : 0);
    const row = completion ? { ...turn, completion } : turn;
    const signal = steer ? active?.signal : undefined;
    const target = steer ? confirmed(steer.pending) : { ...persistence, checkTail };
    snapshotWritten = snapshotWritten
      ? await persistTurnDelta(target, { ...row, seq: seq++, appended: batch }, signal)
      : await persistTurn(target, { ...row, messages: batch }, signal);
    // 最后一条插话也可能只留下半行，不能把相邻的普通消息或终稿拼到损坏行后。
    checkTail = !snapshotWritten && (!!steer || checkTail);
    // 确认过的插话由循环紧接着追加，即使这时收到停止也会进入历史。下次 capture 只收录一次。
    if (snapshotWritten) cursor = committed;
    return snapshotWritten;
  }

  function savePrompt(signal?: AbortSignal) {
    const message: Message = typeof request.text === "string"
      ? { role: "user", parts: [{ type: "text", text: request.text }] }
      : { role: request.text.role, parts: [...request.text.parts] };
    if (request.pendingInput) originalPrompt = structuredClone(message);
    const target = request.pendingInput ? confirmed(request.pendingInput) : persistence;
    return persistTurnSnapshot(target, { ...turn, messages: [snapshot(message, false)] }, signal);
  }

  /** 只有真实写入成功的输入才能交给模型。清理失败不能让已开始的输入重新排队。 */
  async function admit(
    pending: PendingInput, kind: "queue" | "steer",
    write: (signal: AbortSignal) => Promise<boolean>,
  ): Promise<boolean> {
    if (!active || active.signal.aborted || !active.current()) return false;
    try {
      if (await pending.claim({ kind, turnId: turn.turnId, workspaceRoot: active.workspaceRoot }) !== true) return false;
      if (active.signal.aborted || !active.current() || !await write(active.signal)) return false;
    } catch {
      return false;
    }
    try {
      await pending.stored();
    } catch {
      // 转录已是权威记录，宿主只需核查遗留认领，不能因清理异常再次投递。
    }
    return true;
  }

  return {
    done,
    capture,
    async recorded(turnId: string) {
      if (turn.turnId !== turnId) return false;
      await flushChain;
      return snapshotWritten && active?.current() === true && !active.signal.aborted;
    },
    compacted(removedMessages: number) {
      // 被移除的前缀由一条摘要替代。摘要只供模型使用，不能作为用户输入重复保存。
      observed = Math.max(1, observed - removedMessages + 1);
      capture();
    },
    prompt() {
      return request.pendingInput ? admit(request.pendingInput, "queue", savePrompt) : savePrompt(request.signal);
    },
    retainAbortedPrompt() {
      // 处理器可能响应停止而抛出，或把加工过的消息传给已停止的循环。仅在首个入账边界前补齐原件。
      if (!originalPrompt || messages.length || !active?.current()) return;
      if (history.length === observed) history.push(originalPrompt);
      else if (history.length === observed + 1 && history[observed]?.role === "user") history[observed] = originalPrompt;
    },
    steer(item: RuntimeSendRequest, message: Message) {
      const pending = item.pendingInput;
      if (!pending || item.sessionId !== turn.sessionId || item.taskId !== request.taskId) return Promise.resolve(false);
      return enqueue(() => admit(pending, "steer", () => flush(undefined, { message, pending })));
    },
    enqueue(completion?: TurnCompletion) {
      return enqueue(() => flush(completion));
    },
    meter(snapshot: ContextUsageSnapshot) {
      const write = persistContextUsage(persistence, { sessionId: request.sessionId, snapshot }).catch(() => {});
      meters.add(write);
      void write.then(() => meters.delete(write));
    },
    async finish() {
      // 异常退出可能没有终稿，先等工具边界和独立计量写入，再通知删除方。
      await Promise.allSettled([flushChain, ...meters]);
      settle();
    },
  };
}
