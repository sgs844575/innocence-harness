import type { ContextUsageSnapshot } from "@innocenceharness/harness-context-meter";
import type { TurnCompletion } from "@innocenceharness/harness-providers";
import type { Message } from "@innocenceharness/harness-session";
import type { RuntimeOptions, RuntimeSendRequest } from "./runtime-types";
import { persistContextUsage, persistTurn, persistTurnDelta, persistTurnSnapshot } from "./turn-persistence";

/** 按回合跟踪写入。运行结束时的最后一次落盘可能晚于会话资源的释放。 */
export function createTurnWrites(
  options: RuntimeOptions,
  request: RuntimeSendRequest,
  routeId: string,
  history: readonly Message[],
) {
  const persistence = {
    persistDir: options.persistDir,
    fileFor: options.transcriptFileFor,
    log: (level: "warn", msg: string, data?: unknown) => options.hooks.log(level, msg, data),
  };
  const turn = { sessionId: request.sessionId, turnId: request.messageId, routeId };
  // 压缩会原地替换历史前缀。独立保存本轮新增消息的引用，落盘游标不随模型窗口移动。
  const messages: Message[] = [];
  let observed = history.length;
  let cursor = 0;
  function capture() {
    while (observed < history.length) messages.push(history[observed++]!);
  }
  let snapshotWritten = false;
  let seq = 0;
  let flushChain = Promise.resolve();
  const meters = new Set<Promise<void>>();
  let settle!: () => void;
  const done = new Promise<void>((resolve) => { settle = resolve; });

  // 游标只前进到写入开始时的历史长度。首个边界或上次失败后用整轮快照补齐。
  async function flush(completion?: TurnCompletion) {
    capture();
    const committed = messages.length;
    const row = completion ? { ...turn, completion } : turn;
    if (!snapshotWritten) {
      if (!messages.length) return;
      snapshotWritten = await persistTurn(persistence, { ...row, messages: messages.slice() });
    } else {
      const appended = messages.slice(cursor);
      if (!appended.length && !completion) return;
      snapshotWritten = await persistTurnDelta(persistence, { ...row, seq: seq++, appended });
    }
    if (snapshotWritten) cursor = committed;
  }

  return {
    done,
    capture,
    compacted(removedMessages: number) {
      // 被移除的前缀由一条摘要替代。摘要只供模型使用，不能作为用户输入重复保存。
      observed = Math.max(1, observed - removedMessages + 1);
      capture();
    },
    prompt() {
      return persistTurnSnapshot(persistence, {
        ...turn,
        messages: [typeof request.text === "string"
          ? { role: "user", parts: [{ type: "text", text: request.text }] }
          : { role: request.text.role, parts: [...request.text.parts] }],
      }, request.signal);
    },
    enqueue(completion?: TurnCompletion) {
      const run = () => flush(completion);
      flushChain = flushChain.then(run, run);
      return flushChain;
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
