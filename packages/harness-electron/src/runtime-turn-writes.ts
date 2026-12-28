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
  const historyStart = history.length;
  let cursor = historyStart;
  let snapshotWritten = false;
  let seq = 0;
  let flushChain = Promise.resolve();
  const meters = new Set<Promise<void>>();
  let settle!: () => void;
  const done = new Promise<void>((resolve) => { settle = resolve; });

  // 游标只前进到写入开始时的历史长度。首个边界或上次失败后用整轮快照补齐。
  async function flush(completion?: TurnCompletion) {
    const committed = history.length;
    const row = completion ? { ...turn, completion } : turn;
    if (!snapshotWritten) {
      const messages = history.slice(historyStart);
      if (!messages.length) return;
      snapshotWritten = await persistTurn(persistence, { ...row, messages });
    } else {
      const appended = history.slice(cursor);
      if (!appended.length && !completion) return;
      snapshotWritten = await persistTurnDelta(persistence, { ...row, seq: seq++, appended });
    }
    if (snapshotWritten) cursor = committed;
  }

  return {
    done,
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
