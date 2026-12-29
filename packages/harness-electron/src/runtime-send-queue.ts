import { addAbortListener } from "node:events";
import { createPendingInputMailbox, type PendingInputMailbox } from "@innocenceharness/harness-agent-loop";
import type { Message } from "@innocenceharness/harness-session";
import { routeCacheKey, sessionDisposedError } from "./route-cache";
import { DEFAULT_ROUTE_ID, type RuntimeHooks, type RuntimeSendRequest } from "./runtime-types";

interface ParkedSend {
  request: RuntimeSendRequest;
  settle(): void;
  detach?(): void;
}

/** 按路由隔离等待队列和引导信箱。可单独取消的请求必须保有自己的回合。 */
export class RuntimeSendQueue {
  private readonly queued = new Map<string, Set<ParkedSend>>();
  private readonly mailboxes = new Map<string, PendingInputMailbox>();
  private readonly steering = new Map<string, ParkedSend[]>();

  constructor(private readonly admit: (key: string, request: RuntimeSendRequest, message: Message) => Promise<boolean>) {}

  mailboxFor(key: string): PendingInputMailbox {
    let mailbox = this.mailboxes.get(key);
    if (!mailbox) {
      mailbox = createPendingInputMailbox();
      this.mailboxes.set(key, mailbox);
    }
    return mailbox;
  }

  park(key: string, request: RuntimeSendRequest, activeCancellable: boolean): Promise<void> {
    return new Promise<void>((settle) => {
      const parked = { request, settle };
      if (request.interactionMode === "steer" && !request.signal && !activeCancellable) {
        const message: Message = typeof request.text === "string"
          ? { role: "user", parts: [{ type: "text", text: request.text }] }
          : { role: request.text.role, parts: [...request.text.parts] };
        this.mailboxFor(key).push(message, parked, request.pendingInput
          ? (candidate) => this.admit(key, request, candidate)
          : undefined);
        const steering = this.steering.get(key) ?? [];
        steering.push(parked);
        this.steering.set(key, steering);
        request.onDisposition?.("steered");
      } else {
        this.enqueue(key, parked);
      }
    });
  }

  private enqueue(key: string, parked: ParkedSend): void {
    const queue = this.queued.get(key) ?? new Set<ParkedSend>();
    queue.add(parked);
    this.queued.set(key, queue);
    const { signal } = parked.request;
    if (signal) {
      // 只摘除本次请求，用户回合与其他任务的顺序保持不变。
      const subscription = addAbortListener(signal, () => {
        if (!queue.delete(parked)) return;
        if (!queue.size) this.queued.delete(key);
        parked.settle();
      });
      parked.detach = () => subscription[Symbol.dispose]();
    }
    parked.request.onDisposition?.("queued");
  }

  /** 本轮消费过的引导随本轮结束，尚未消费的引导依次转为独立后续回合。 */
  next(key: string): ParkedSend | undefined {
    const remainder = this.mailboxes.get(key)?.drain() ?? [];
    const pending = new Set(remainder.map((input) => input.data));
    const steering = this.steering.get(key) ?? [];
    this.steering.delete(key);
    for (const parked of steering) {
      if (!pending.has(parked)) parked.settle();
    }
    for (const input of remainder) {
      const parked = input.data as ParkedSend | undefined;
      if (parked) this.enqueue(key, parked);
    }

    const queue = this.queued.get(key);
    if (!queue) return;
    for (const parked of queue) {
      queue.delete(parked);
      if (!queue.size) this.queued.delete(key);
      parked.detach?.();
      if (!parked.request.signal?.aborted) return parked;
      parked.settle();
    }
  }

  /** 释放路由时先移除全部监听，再通知未启动的请求。已并入运行中回合的引导静默结清。 */
  drop(match: string, hooks: RuntimeHooks, exact = false): void {
    const matches = (key: string) => exact ? key === match : key.startsWith(match);
    const dropped: ParkedSend[] = [];
    for (const [key, queue] of this.queued) {
      if (!matches(key)) continue;
      this.queued.delete(key);
      for (const parked of queue) {
        parked.detach?.();
        dropped.push(parked);
      }
    }
    for (const [key, mailbox] of this.mailboxes) {
      if (!matches(key)) continue;
      const pending = new Set(mailbox.drain().map((input) => input.data));
      const settling: ParkedSend[] = [];
      for (const parked of this.steering.get(key) ?? []) {
        if (parked.request.pendingInput) {
          // 未晋升的插话没有独立助手占位。尚未触碰的静默保留，已开始认领的等所属回合结清。
          if (pending.has(parked)) parked.settle();
          else settling.push(parked);
        } else if (pending.has(parked)) dropped.push(parked);
        else parked.settle();
      }
      if (settling.length) this.steering.set(key, settling);
      else this.steering.delete(key);
      this.mailboxes.delete(key);
    }
    for (const parked of dropped) {
      const { request } = parked;
      if (!request.signal?.aborted) {
        const key = routeCacheKey(request.sessionId, request.routeId || DEFAULT_ROUTE_ID);
        hooks.onError(request.sessionId, request.messageId, sessionDisposedError(key).message);
      }
      parked.settle();
    }
  }
}
