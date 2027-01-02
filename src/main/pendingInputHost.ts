import type { RuntimeSendRequest } from "@innocenceharness/harness-electron";
import type { AttachmentPart, ChatAutomationStartedEvent, ChatInputReturnedEvent, ChatMessage } from "../shared/ipc";
import type {
  PendingInputView, PendingRecoveryCommand, PendingRecoveryList, PendingRecoveryResult,
} from "../shared/pendingRecoveryIpc";
import { hasPageImages, validateAttachmentsForSend } from "./attachments";
import { assertAttachmentModel, attachmentReason, pendingDelivery, unavailableReason, workspaceIdentity, type InputContext, type InputTarget } from "./pendingInputContext";
import type { PendingInputRecord, PendingInputStore } from "./pendingInputStore";
import { createPendingInputTimeline } from "./pendingInputTimeline";
import { ensureSessionScratchDir, sessionScratchDir } from "./sessionScratch";
import * as sessions from "./sessions";

interface Ports extends InputContext {
  nextId(): string;
  mode(): "queue" | "steer";
  submit(request: RuntimeSendRequest): Promise<void>;
  publish(event?: ChatAutomationStartedEvent): void;
  changed(sessionId: string): void;
  returned?(event: ChatInputReturnedEvent): void;
  steered(sessionId: string): () => void;
  withdrawn?(sessionId: string, indices: readonly number[]): void;
}

const failed = { ok: false, reason: "failed" } as const;
const stale = { ok: false, reason: "stale" } as const;
const unavailable = { ok: false, reason: "unavailable" } as const;

function validRef(command: PendingRecoveryCommand) {
  return command && (command.action === "discard" || command.action === "send") &&
    [command.sessionId, command.id, command.version].every((value) => typeof value === "string" && value.length && value.length <= 128) &&
    Object.keys(command).every((key) => ["sessionId", "id", "version", "action"].includes(key));
}

function partsOf(text: string, attachments: readonly AttachmentPart[]) {
  return [...(text ? [{ type: "text" as const, text }] : []), ...attachments];
}

export function createPendingInputHost(ports: Ports) {
  const live = createPendingInputTimeline(ports.returned);
  const waiting = new Map<string, Promise<void>>();
  let moving = false;
  const busy = (id?: string) => moving || (id ? waiting.has(id) : waiting.size > 0);
  const available = (id: string) => !moving && !ports.unavailable(id);
  const context: InputContext = { ...ports, unavailable: (id) => !available(id) };

  // 同会话内先接收后调度。队列只等候接收确认，后续发送仍可在前一轮运行时插话。
  function ordered<T>(id: string, work: () => Promise<T>): Promise<T> {
    const operation = (waiting.get(id) ?? Promise.resolve()).then(work);
    const done = operation.then(() => {}, () => {});
    waiting.set(id, done);
    void done.then(() => { if (waiting.get(id) === done) waiting.delete(id); });
    return operation;
  }

  async function settled() {
    await Promise.all(waiting.values());
    await sessions.pendingInputs()?.settled();
  }

  function track(record: PendingInputRecord, completion: Promise<void>, cleanup?: () => void) {
    const finish = () => {
      if (!live.finish(record.id)) cleanup?.();
      ports.changed(record.sessionId);
    };
    void completion.then(finish, finish);
  }

  function dispatch(
    sessionId: string, text: string, attachments: readonly AttachmentPart[],
    messageId: string, mode: "queue" | "steer", target: InputTarget, record?: PendingInputRecord, prompt?: ChatMessage,
  ) {
    let placeholder: ChatMessage | undefined;
    let promote: (() => void) | undefined;
    let inputId: string | undefined;
    const { taskId, routeId } = target;
    const current = () => !!record && live.has(record.id);
    const completion = ports.submit({
      sessionId, taskId, routeId, messageId, interactionMode: mode,
      text: attachments.length ? { role: "user", parts: partsOf(text, attachments) } : text,
      ...(!record && attachments.some(hasPageImages) && { beforePrompt: () => assertAttachmentModel(ports, text, attachments) }),
      ...(record && { pendingInput: pendingDelivery(context, sessions.pendingInputs()!, record, current, false, messageId,
        () => {
          live.confirm(record.id);
          if (prompt && sessions.confirmWaitingPrompt(sessionId, prompt)) ports.publish();
        }) }),
      onDisposition(disposition) {
        if (disposition === "steered") {
          inputId = sessions.placeSteeredInput(sessionId);
          promote = ports.steered(sessionId);
          return;
        }
        if (placeholder) return;
        promote?.();
        promote = undefined;
        placeholder = { id: messageId, role: "assistant", parts: [], createdAt: Date.now(), streaming: true };
        sessions.appendMessage(sessionId, placeholder, inputId);
        ports.publish();
      },
    });
    if (record) track(record, completion, () => {
      if (!prompt) return;
      const positions = sessions.withdrawUnsent(sessionId, prompt, placeholder);
      // 尚在本轮的插话只撤回一次在所有等待任务之前预留的位置。
      if (promote) promote();
      else if (positions.length) ports.withdrawn?.(sessionId, positions);
      live.withdraw(sessionId, prompt.id, messageId);
      ports.publish();
    });
    return messageId;
  }

  async function send(sessionId: string, text: string, requestedId?: string, input: AttachmentPart[] = []) {
    const trimmed = text.trim();
    const attachments = structuredClone(input);
    if (!available(sessionId)) throw new Error("Session unavailable");
    const session = sessions.requireSessionHistory(sessionId);
    const target = { ...ports.resolve(sessionId) };
    const { routeId, taskId, workspaceRoot } = target;
    const scratch = !taskId && !session.workspaceRoot && workspaceRoot === sessionScratchDir(sessionId);
    const identity = workspaceIdentity(workspaceRoot);
    if (taskId && !identity) throw new Error("Task workspace unavailable");
    const wasBusy = ports.running(sessionId);
    const mode = ports.mode();
    const original = () => {
      const now = ports.resolve(sessionId);
      return available(sessionId) && sessions.requireSessionHistory(sessionId) === session &&
        now.routeId === routeId && now.taskId === taskId && now.workspaceRoot === workspaceRoot && now.background === target.background &&
        (!identity && scratch || workspaceIdentity(workspaceRoot) === identity);
    };
    return ordered(sessionId, async () => {
      if (!trimmed && !attachments.length) throw new Error("empty message");
      await validateAttachmentsForSend(attachments, ports.vision());
      assertAttachmentModel(ports, trimmed, attachments);
      if (!original()) throw new Error("Session unavailable");
      const messageId = ports.nextId();
      const promptId = sessions.adoptMessageId(sessionId, requestedId);
      let record: PendingInputRecord | undefined;
      if (!session.aux && (wasBusy || ports.running(sessionId))) {
        const store = sessions.pendingInputs();
        if (!store) throw new Error("Session storage unavailable");
        // 首轮仍在构建时，暂存工作区可能尚未由运行时建立。
        if (scratch && !identity) {
          try { await ensureSessionScratchDir(sessionId); }
          catch { throw new Error("Workspace unavailable"); }
          if (!original()) throw new Error("Session unavailable");
        }
        const workspaceId = workspaceIdentity(workspaceRoot);
        if (!workspaceId) throw new Error("Workspace unavailable");
        record = await store.put({
          sessionId, sessionCreatedAt: session.createdAt, routeId, taskId, workspaceRoot, workspaceId,
          ...(target.background && { background: true as const }), turnId: messageId, text: trimmed, attachments, kind: mode,
        }, () => original() && sessions.pendingInputs() === store && workspaceIdentity(workspaceRoot) === workspaceId);
        if (!available(sessionId) || sessions.pendingInputs() !== store ||
            unavailableReason(context, record, false, false)) {
          // 已接收但目标已变，交给原会话查看，避免投递给后来绑定的路由。
          live.withdraw(sessionId, promptId, messageId);
          ports.changed(sessionId);
          return { messageId };
        }
        live.begin(record, messageId, promptId);
      }
      const prompt: ChatMessage = {
        id: promptId, role: "user",
        parts: partsOf(trimmed, attachments), createdAt: Date.now(),
      };
      if (record) sessions.appendWaitingPrompt(sessionId, prompt);
      else sessions.appendMessage(sessionId, prompt);
      ports.publish();
      dispatch(sessionId, trimmed, attachments, messageId, mode, target, record, prompt);
      return { messageId };
    });
  }

  async function list(sessionId: string): Promise<PendingRecoveryList> {
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 128) return unavailable;
    try {
      const session = sessions.requireSessionHistory(sessionId);
      if (session.aux) return { ok: true, items: [] };
      const store = sessions.pendingInputs();
      if (!store) return unavailable;
      const items: PendingInputView[] = [];
      for (const record of await store.list(sessionId)) {
        const { id, version, kind, createdAt, text, workspaceRoot, taskId } = record;
        if (live.has(id) || record.sessionCreatedAt !== session.createdAt) continue;
        const reason = unavailableReason(context, record, true, true) ?? await attachmentReason(context, record);
        items.push({
          id, version, sessionId, kind, createdAt, order: record.order, text, workspaceRoot,
          source: taskId ? "task" : record.background ? "background" : "main",
          attachments: record.attachments.map((part) => ({
            name: part.name, byteLength: part.source.byteLength,
            ...(hasPageImages(part) && { pages: part.representations.map((item) => item.page!) }),
          })),
          ...(reason && { reason }),
        });
      }
      if (sessions.pendingInputs() !== store || sessions.requireSessionHistory(sessionId) !== session) return unavailable;
      return { ok: true, items };
    } catch {
      return unavailable;
    }
  }

  async function resume(
    store: PendingInputStore, record: PendingInputRecord, current: () => boolean,
  ): Promise<PendingRecoveryResult> {
    const { sessionId, routeId, taskId, text, attachments } = record;
    const reason = await attachmentReason(context, record) ?? unavailableReason(context, record, true, true);
    if (reason) return { ok: false, reason };
    if (!current()) return stale;
    const messageId = ports.nextId();
    const parts = partsOf(text, attachments);
    live.begin(record, messageId);
    // 仅在真实提示已存入转录之后通知界面。启动失败时不制造新的用户气泡。
    return new Promise((resolve) => {
      const completion = ports.submit({
        sessionId, routeId, taskId, messageId, interactionMode: "queue",
        text: attachments.length ? { role: "user", parts } : text,
        pendingInput: pendingDelivery(context, store, record, current, true, messageId, () => live.confirm(record.id)),
        onTurnStart() {
          const createdAt = Date.now();
          const index = sessions.requireSessionHistory(sessionId).messages.length;
          ports.publish({
            sessionId, index,
            prompt: { id: sessions.adoptMessageId(sessionId, undefined), role: "user", parts, createdAt },
            assistant: { id: messageId, role: "assistant", parts: [], streaming: true, createdAt },
          });
          resolve({ ok: true, action: "sent" });
        },
      });
      track(record, completion);
      const ended = () => resolve(failed);
      void completion.then(ended, ended);
    });
  }

  async function command(input: PendingRecoveryCommand, current: () => boolean = () => true): Promise<PendingRecoveryResult> {
    if (!validRef(input)) return stale;
    const { action, sessionId, id, version } = input;
    return ordered(sessionId, async (): Promise<PendingRecoveryResult> => {
      try {
        const store = sessions.pendingInputs();
        if (!store || !available(sessionId)) return unavailable;
        const record = (await store.list(sessionId)).find((row) => row.id === id && row.version === version);
        const session = sessions.requireSessionHistory(sessionId);
        if (!record || session.aux || record.sessionCreatedAt !== session.createdAt || live.has(id) ||
            store !== sessions.pendingInputs() || !current()) return stale;
        if (action === "discard") {
          const valid = () => current() && available(sessionId) && store === sessions.pendingInputs() &&
            sessions.requireSessionHistory(sessionId) === session;
          if (!await store.remove({ sessionId, id, version }, valid)) return stale;
          ports.changed(sessionId);
          return { ok: true, action: "discarded" };
        }
        const reason = unavailableReason(context, record, true, true);
        return reason ? { ok: false, reason } : await resume(store, record, current);
      } catch {
        return unavailable;
      }
    });
  }

  return {
    send, command, list, busy, settled, ordered, available, resolve: ports.resolve,
    active: live.active, provisional: live.provisional,
    resend: (id: string, text: string, attachments: readonly AttachmentPart[]) =>
      dispatch(id, text, attachments, ports.nextId(), "queue", ports.resolve(id)),
    async rewind<T>(id: string, validate: () => void | Promise<void>, run: () => T) {
      return ordered(id, async () => {
        if (!available(id)) throw new Error("Session unavailable");
        await validate();
        await sessions.pendingInputs()?.expire(id);
        ports.changed(id);
        return run();
      });
    },
    async migrate(run: () => Promise<{ ok: boolean; error?: string }>) {
      if (busy() || live.any()) return { ok: false, error: "Pending messages are busy" };
      moving = true;
      let committed = false;
      try {
        await settled();
        const result = await run();
        committed = result.ok;
        return result;
      } finally {
        moving = committed;
      }
    },
  };
}
