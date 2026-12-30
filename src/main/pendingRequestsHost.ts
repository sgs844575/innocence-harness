import { win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ChatPermissionEvent, ChatQuestionEvent, Session } from "../shared/ipc";
import {
  samePendingRequest, type PendingRequestItem, type PendingRequestKind, type PendingRequestLocation,
  type PendingRequestRef, type PendingRequestSnapshot,
} from "../shared/pendingRequestsIpc";
import type { PendingQuestionRegistry } from "./askUserPort";
import type { PendingPermissionRegistry } from "./permissionActions";
import { createQuestionOrigins, requestOrigin } from "./pendingRequestOrigins";

type Owner = Pick<Session, "id" | "title" | "workspaceRoot" | "createdAt" | "aux">;
interface Options {
  pendingAsks: PendingPermissionRegistry;
  pendingQuestions: PendingQuestionRegistry;
  session(id: string): Owner | undefined;
  archived(id: string): boolean;
  changed(revision: number): void;
}

interface Stamp extends PendingRequestRef {
  createdAt: number;
}

/** 自动标题可能来自输入首行。疑似凭据、路径、命令或补丁整段舍弃，不在清单保留片段。 */
function label(raw: string | undefined) {
  const value = raw?.trim();
  if (!value || value.length > 240 || /[\p{Cc}\p{Cf}\\/=$|;<>@`]/u.test(value)) return;
  if (/(?:^|[\s:：])(?:[+-]{2,}|[\w.-]+\s+-{1,2}\w|(?:diff|echo|export|set|exec)\s)/i.test(value)) return;
  if (/["{}]|(?:authorization|bearer|password|passwd|secret|api[ _-]?key|token|credential|cookie|口令|密码|令牌|密钥)\s*[:：\s]/iu.test(value)) return;
  if (/(?:[A-Za-z\d_-]{32,}|(?:^|\W)(?:sk|pk|key|token)[_-][\w-]{8,}|\bwww\.)/i.test(value)) return;
  return value;
}

function display(owner: Owner, event: ChatQuestionEvent | ChatPermissionEvent, stamp: Stamp, archived: boolean) {
  const { sessionId, requestId, kind, serial } = stamp;
  const origin = requestOrigin(event.origin);
  const project = owner.workspaceRoot && win32.isAbsolute(owner.workspaceRoot) && label(win32.basename(owner.workspaceRoot));
  const source = origin?.kind === "main" && origin.taskId ? "task" : origin?.kind ?? "unknown";
  return {
    sessionId, requestId, kind, serial, title: label(owner.title) ?? owner.id, source,
    surface: owner.aux ? "aux" : "chat", archived,
    ...(project && { project }),
    ...(origin?.routeId && { routeId: origin.routeId }),
    ...(origin?.taskId && { taskId: origin.taskId }),
    ...(origin?.childId && { childId: origin.childId }),
  } satisfies PendingRequestItem;
}

/** 只投影两张活卡登记表，不保留工具参数、题目、授权链接、回答或转录。 */
export function createPendingRequestsHost(options: Options) {
  const origins = createQuestionOrigins();
  let revision = 0;
  let serial = 0;
  let disposed = false;
  let unavailable = false;
  let items: PendingRequestItem[] = [];
  let stamps = new Map<object, Stamp>();
  const retired = new WeakSet<object>();

  function session(id: string) {
    const record = options.session(id);
    return record && record.id === id && Number.isSafeInteger(record.createdAt) && record.createdAt >= 0
      ? record : undefined;
  }

  /** 固定进入异步登记或排队时的会话身份，不可把旧请求发布给同号新会话。 */
  function bind(id: string) {
    const read = () => {
      if (disposed) return;
      try { return session(id)?.createdAt; } catch { return; }
    };
    const born = read();
    return () => born !== undefined && born === read();
  }

  function collect() {
    const result: PendingRequestItem[] = [];
    const live = new Map<object, Stamp>();
    const owners = new Map<string, { record: Owner; archived: boolean } | undefined>();
    let next = serial;
    function append(requestId: string, entry: { sessionId: string; event: ChatPermissionEvent | ChatQuestionEvent },
      kind: PendingRequestKind) {
      const { event, sessionId } = entry;
      if (retired.has(entry) || !requestId || event.requestId !== requestId || event.sessionId !== sessionId) return;
      if (!owners.has(sessionId)) {
        const record = session(sessionId);
        owners.set(sessionId, record && { record, archived: options.archived(sessionId) });
      }
      const owner = owners.get(sessionId);
      const previous = stamps.get(entry);
      if (!owner || previous && (previous.createdAt !== owner.record.createdAt || previous.sessionId !== sessionId ||
          previous.kind !== kind || previous.requestId !== requestId)) {
        retired.add(entry);
        return;
      }
      const stamp = previous ?? { serial: ++next, sessionId, requestId, kind, createdAt: owner.record.createdAt };
      live.set(entry, stamp);
      result.push(display(owner.record, event, stamp, owner.archived));
    }
    for (const [id, card] of options.pendingAsks) append(id, card, "permission");
    for (const [id, card] of options.pendingQuestions)
      append(id, card, card.event.kind === "authorization" ? "authorization" : "question");
    for (const entry of stamps.keys()) if (!live.has(entry)) retired.add(entry);
    stamps = live;
    serial = next;
    return result.sort((a, b) => a.serial - b.serial);
  }

  function refresh() {
    if (disposed) return;
    try {
      const next = collect();
      if (!unavailable && isDeepStrictEqual(items, next)) return;
      items = next;
      unavailable = false;
    } catch {
      if (unavailable) return;
      unavailable = true;
    }
    ++revision;
    try { options.changed(revision); } catch { /* 窗口重建后仍可拉取当前状态。 */ }
  }

  function list(): PendingRequestSnapshot {
    refresh();
    if (disposed || unavailable) throw new Error("Pending requests unavailable");
    return { revision, items: items.map(item => ({ ...item })) };
  }

  function locate(ref: PendingRequestRef): PendingRequestLocation {
    refresh();
    if (disposed || unavailable) return { ok: false, reason: "unavailable" };
    const item = ref && items.find(row => samePendingRequest(row, ref));
    if (!item) return { ok: false, reason: "expired" };
    if (item.archived) return { ok: false, reason: "archived" };
    return { ok: true, revision, item: { ...item } };
  }

  function dispose() {
    disposed = true;
    origins.dispose();
    stamps.clear();
    items = [];
  }

  return { list, locate, refresh, dispose, bind, origins };
}

export type PendingRequestsHost = ReturnType<typeof createPendingRequestsHost>;
