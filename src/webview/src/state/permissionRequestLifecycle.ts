import { useEffect, useRef } from "react";
import type {
  ChatPermissionEvent,
  PermissionChoice,
  PermissionResponseOptions,
  PermissionResult,
} from "../../../shared/ipc";
import { api } from "../lib/ipc";
import { endsWithReply } from "./chatStream";
import { ChildToolQuestions } from "./childToolQuestions";

interface PermissionDrafts {
  permissionNotes: Record<string, string>;
  permissionDenialOpen: Record<string, boolean>;
}

interface LiveRequest {
  event: ChatPermissionEvent;
  arrival: number;
  responding?: boolean;
}

interface SessionRequests {
  requests: Map<string, LiveRequest>;
  drafts: PermissionDrafts;
  revision: number;
}

interface RestoreSession {
  startRevision: number;
  settled: Set<string>;
  ended: Set<string>;
}

interface SettledEvent {
  sessionId: string;
  requestId: string;
}

const emptyDrafts = (): PermissionDrafts => ({ permissionNotes: {}, permissionDenialOpen: {} });

/**
 * 审批请求生命周期的单一所有者：只保存活跃请求及其草稿。
 * 恢复从快照开始时的版本号出发，成功空响应清除旧缓存，仅保留在途新到达；
 * 失败响应不改状态，结算守卫仅存在于恢复期间。
 */
export class PermissionRequestLifecycle {
  /** 与会话流共享生命周期，独立于权限请求登记、草稿及结算。 */
  readonly childQuestions = new ChildToolQuestions();
  private readonly sessions = new Map<string, SessionRequests>();
  private readonly restores = new Map<string, RestoreSession>();
  private readonly requestListeners = new Set<(sessionId: string) => void>();
  private readonly settledListeners = new Set<(event: SettledEvent) => void>();
  private disposed = false;

  get size(): number {
    return this.sessions.size;
  }

  get requestCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) count += session.requests.size;
    return count;
  }

  upsert(sessionId: string, request: ChatPermissionEvent): void {
    if (this.disposed || request.sessionId !== sessionId) return;
    const restore = this.restores.get(sessionId);
    if (restore?.settled.has(request.requestId) || (endsWithReply(request) && restore?.ended.has(request.messageId))) return;
    const session = this.session(sessionId);
    if (session.requests.has(request.requestId)) return;
    session.revision += 1;
    session.requests.set(request.requestId, { event: request, arrival: session.revision });
    this.notifyRequests(sessionId);
  }

  hasRequest(sessionId: string, requestId: string): boolean {
    return this.sessions.get(sessionId)?.requests.has(requestId) === true;
  }

  requests(sessionId: string): ChatPermissionEvent[] {
    return [...(this.sessions.get(sessionId)?.requests.values() ?? [])].map((entry) => entry.event);
  }

  setNote(sessionId: string, requestId: string, note: string): void {
    const session = this.sessions.get(sessionId);
    if (!session?.requests.has(requestId)) return;
    session.drafts.permissionNotes[requestId] = note;
  }

  /** 多张卡同时打开时，只让最近激活的拒绝编辑区恢复焦点。 */
  setDenialOpen(sessionId: string, requestId: string, open: boolean): void {
    const session = this.sessions.get(sessionId);
    if (!session?.requests.has(requestId)) return;
    session.drafts.permissionDenialOpen = open ? { [requestId]: true } : {};
  }

  snapshot(sessionId: string): PermissionDrafts {
    const drafts = this.sessions.get(sessionId)?.drafts ?? emptyDrafts();
    return {
      permissionNotes: { ...drafts.permissionNotes },
      permissionDenialOpen: { ...drafts.permissionDenialOpen },
    };
  }

  settle(sessionId: string, requestId: string): void {
    if (this.disposed) return;
    this.restores.get(sessionId)?.settled.add(requestId);
    const session = this.sessions.get(sessionId);
    let changed = false;
    if (session?.requests.delete(requestId)) {
      delete session.drafts.permissionNotes[requestId];
      delete session.drafts.permissionDenialOpen[requestId];
      changed = true;
    }
    if (!this.restores.has(sessionId)) this.deleteEmptySession(sessionId);
    if (changed) this.notifyRequests(sessionId);
    this.settledListeners.forEach((listener) => listener({ sessionId, requestId }));
  }

  endTurn(sessionId: string, messageId: string): void {
    if (!messageId) return;
    this.restores.get(sessionId)?.ended.add(messageId);
    for (const request of this.requests(sessionId)) {
      if (request.messageId === messageId && endsWithReply(request)) this.settle(sessionId, request.requestId);
    }
  }

  async respond(sessionId: string, requestId: string, choice: PermissionChoice,
    options?: PermissionResponseOptions): Promise<void | PermissionResult> {
    const current = () => this.sessions.get(sessionId)?.requests.get(requestId);
    const entry = current();
    if (!entry) return { ok: false, reasonCode: "expired" };
    if (entry.responding) return { ok: false, reasonCode: "stale" };
    entry.responding = true;
    try {
      const result = await api.respondChatPermission(requestId, choice, options);
      // 旧式空回执仅兼容普通决定，保存项目规则需主机明确确认。
      if (result === undefined && options?.save) return { ok: false, reasonCode: "writeFailed" };
      if (current() === entry && (result === undefined || result.ok)) this.settle(sessionId, requestId);
      return result;
    } catch {
      return { ok: false, reasonCode: "writeFailed" };
    } finally {
      entry.responding = false;
    }
  }

  async restore(sessionId: string, load: () => Promise<ChatPermissionEvent[]>): Promise<void> {
    if (this.disposed) return;
    const session = this.session(sessionId);
    const previous = this.restores.get(sessionId);
    const restore: RestoreSession = {
      startRevision: session.revision,
      settled: previous?.settled ?? new Set(),
      ended: previous?.ended ?? new Set(),
    };
    this.restores.set(sessionId, restore);
    try {
      const events = await load();
      if (this.disposed || this.restores.get(sessionId) !== restore) return;
      const merged = new Map<string, LiveRequest>();
      for (const [id, entry] of session.requests) {
        if (entry.arrival > restore.startRevision && !restore.settled.has(id)) merged.set(id, entry);
      }
      for (const event of events) {
        if (event.sessionId !== sessionId || restore.settled.has(event.requestId)
          || (endsWithReply(event) && restore.ended.has(event.messageId))) continue;
        if (!merged.has(event.requestId)) {
          const existing = session.requests.get(event.requestId);
          merged.set(event.requestId, existing ?? { event, arrival: session.revision + 1 });
        }
      }
      session.requests = merged;
      session.revision += 1;
      this.pruneDrafts(session);
      this.notifyRequests(sessionId);
    } catch {
      // 读取失败不是权威空响应：保留仍有效的请求与草稿。
    } finally {
      if (this.restores.get(sessionId) === restore) {
        this.restores.delete(sessionId);
        this.deleteEmptySession(sessionId);
      }
    }
  }

  /** 仅通知发生变化的会话；空恢复也通知，以便可见视图清除旧卡。 */
  subscribeRequests(listener: (sessionId: string) => void): () => void {
    if (this.disposed) return () => {};
    this.requestListeners.add(listener);
    return () => this.requestListeners.delete(listener);
  }

  onSettled(listener: (event: SettledEvent) => void): () => void {
    if (this.disposed) return () => {};
    this.settledListeners.add(listener);
    return () => this.settledListeners.delete(listener);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.childQuestions.dispose();
    this.sessions.clear();
    this.restores.clear();
    this.requestListeners.clear();
    this.settledListeners.clear();
  }

  private session(sessionId: string): SessionRequests {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = { requests: new Map(), drafts: emptyDrafts(), revision: 0 };
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  private pruneDrafts(session: SessionRequests): void {
    session.drafts.permissionNotes = Object.fromEntries(
      Object.entries(session.drafts.permissionNotes).filter(([id]) => session.requests.has(id)),
    );
    session.drafts.permissionDenialOpen = Object.fromEntries(
      Object.entries(session.drafts.permissionDenialOpen).filter(([id]) => session.requests.has(id)),
    );
  }

  private deleteEmptySession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session && session.requests.size === 0 && Object.keys(session.drafts.permissionNotes).length === 0
      && Object.keys(session.drafts.permissionDenialOpen).length === 0) this.sessions.delete(sessionId);
  }

  private notifyRequests(sessionId: string): void {
    this.requestListeners.forEach((listener) => listener(sessionId));
  }
}

/** 独立 hook 的局部所有者；App 显式共享同一实例并在卸载时释放。 */
export function usePermissionRequestLifecycle(): PermissionRequestLifecycle {
  const ownerRef = useRef<PermissionRequestLifecycle | null>(null);
  if (ownerRef.current === null) ownerRef.current = new PermissionRequestLifecycle();
  const generation = useRef(0);
  useEffect(() => {
    const mounted = ++generation.current;
    // 同一轮挂载检查可能重用这份所有者，真正离开界面才释放。
    return () => queueMicrotask(() => {
      if (mounted === generation.current) ownerRef.current?.dispose();
    });
  }, []);
  return ownerRef.current;
}
