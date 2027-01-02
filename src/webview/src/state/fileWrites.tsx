import { ArrowLeft } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { FileWritesApi, WriteActor, WriteRecord, WriteSnapshot } from "../../../shared/fileWrites";
import type { Session } from "../../../shared/ipc";

type Target = WriteActor & { sequence: number; returning: boolean };
interface Journey {
  target: Target;
  origin?: WriteActor;
}
interface Controls {
  snapshot: WriteSnapshot;
  journey?: Journey;
  canVisit(actor: WriteActor): boolean;
  visit(from: WriteActor, to: WriteActor, returning: boolean): void;
}
interface Options {
  client?: FileWritesApi;
  activeId: string | null;
  sessions: readonly Session[];
  archived: Readonly<Record<string, boolean>>;
  onGo(actor: WriteActor): void;
  onUnavailable(): void;
  children: ReactNode;
}
const empty: WriteSnapshot = { revision: -1, records: [] };
const none: ReadonlyMap<string, WriteRecord> = new Map();
const Context = createContext<Controls | null>(null);
const Scope = createContext<{ sessionId?: string; childId?: string; records: ReadonlyMap<string, WriteRecord> }>({ records: none });

function same(a: WriteActor, b: WriteActor) {
  return a.invocationId === b.invocationId && a.sessionId === b.sessionId && a.createdAt === b.createdAt &&
    a.childId === b.childId && a.parentInvocationId === b.parentInvocationId && a.taskId === b.taskId && a.routeId === b.routeId;
}

/** 报告只描述当次调用。旧快照不能把已结束的写入重新标成正在写入。 */
export function FileWriteProvider(options: Options) {
  const { client, sessions, archived, activeId } = options;
  const [snapshot, setSnapshot] = useState(empty);
  const [journey, setJourney] = useState<Journey>();
  const sequence = useRef(0);
  const latest = useRef(options);
  latest.current = options;
  useEffect(() => {
    setSnapshot(empty);
    if (!client) return;
    let active = true;
    const receive = (next: WriteSnapshot) => {
      if (active) setSnapshot((old) => next.revision > old.revision ? next : old);
    };
    const off = client.onFileWrites(receive);
    void client.fileWrites().then(receive).catch(() => undefined);
    return () => { active = false; off(); };
  }, [client]);
  useEffect(() => {
    sequence.current++;
    setJourney((current) => current?.target.sessionId === activeId ? current : undefined);
    return () => { sequence.current++; };
  }, [activeId, client]);

  const visible = useMemo(() => new Map(sessions.filter((session) => !session.aux && !archived[session.id])
    .map((session) => [session.id, session.createdAt])), [sessions, archived]);
  const canVisit = useCallback((actor: WriteActor) =>
    !!actor.invocationId && (!actor.parentInvocationId || !!actor.childId) && visible.get(actor.sessionId) === actor.createdAt,
  [visible]);
  const visit = useCallback((from: WriteActor, to: WriteActor, returning: boolean) => {
    if (!client || !canVisit(from) || !canVisit(to) || from.sessionId !== latest.current.activeId) return;
    const id = ++sequence.current;
    void client.locateFileWrite(to.sessionId, to.invocationId).then((verified) => {
      if (id !== sequence.current || latest.current.activeId !== from.sessionId) return;
      if (!verified || !same(verified, to) || [from, to].some((actor) => latest.current.archived[actor.sessionId] ||
          !latest.current.sessions.some((s) => s.id === actor.sessionId && s.createdAt === actor.createdAt))) {
        latest.current.onUnavailable();
        return;
      }
      setJourney({ target: { ...verified, sequence: id, returning }, origin: returning ? undefined : from });
      latest.current.onGo(verified);
    }).catch(() => { if (sequence.current === id) latest.current.onUnavailable(); });
  }, [client, canVisit]);
  const value = useMemo(() => ({
    snapshot, journey: journey && canVisit(journey.target) ? journey : undefined, canVisit, visit,
  }), [snapshot, journey, canVisit, visit]);
  return <Context.Provider value={value}>{options.children}</Context.Provider>;
}

export function useFileWriteTarget() {
  return useContext(Context)?.journey?.target;
}

export function FileWriteScope({ sessionId, childId, children }: {
  sessionId?: string | null; childId?: string; children: ReactNode;
}) {
  const context = useContext(Context);
  const snapshot = context?.snapshot;
  const canVisit = context?.canVisit;
  const records = useMemo(() => {
    if (!sessionId || !snapshot?.records.length) return none;
    const rows = new Map<string, WriteRecord>();
    const duplicates = new Set<string>();
    for (const record of snapshot.records) {
      const actor = record.actor;
      if (actor.sessionId !== sessionId || actor.childId !== childId || !canVisit?.(actor)) continue;
      if (rows.has(actor.invocationId)) duplicates.add(actor.invocationId);
      rows.set(actor.invocationId, record);
    }
    for (const duplicate of duplicates) rows.delete(duplicate);
    return rows;
  }, [snapshot, sessionId, childId, canVisit]);
  const value = useMemo(() => ({ sessionId: sessionId ?? undefined, childId, records }), [sessionId, childId, records]);
  return <Scope.Provider value={value}>{children}</Scope.Provider>;
}

export function useFileWriteRecords() {
  return useContext(Scope).records;
}

export function useFileWrite(invocationId?: string) {
  const context = useContext(Context);
  const { sessionId, childId } = useContext(Scope);
  const target = context?.journey?.target;
  const record = useFileWriteRecords().get(invocationId ?? "");
  const owner = record?.owner;
  const activeOwner = !!owner && !!context?.snapshot.records.some((row) => row.kind === "writing" && same(row.actor, owner));
  const locate = record && owner && context?.canVisit(owner)
    ? () => context.visit(record.actor, owner, false) : undefined;
  const targeted = !!target && target.sessionId === sessionId && target.childId === childId && target.invocationId === invocationId;
  return { record, activeOwner, locate, targeted };
}

export function FileWriteBack({ t, sessionId, childId }: { t: (key: string) => string; sessionId?: string; childId?: string }) {
  const context = useContext(Context);
  const journey = context?.journey;
  const origin = journey?.origin;
  const back = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const button = back.current;
    if (!button || button.disabled || !journey || !origin || !context) return;
    // 在工具行或窄窗来源抽屉内先回到原调用。编辑器和更上层的弹窗仍各自处理退出。
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        !(event.target instanceof Element) || event.target.closest('input,textarea,select,[contenteditable="true"],[role="menu"],details[open]')) return;
      const drawer = button.closest('[data-shell-drawer="agents"]');
      if (button.closest("[inert],[hidden]") || event.target.closest('[role="dialog"],[role="alertdialog"]') !== drawer) return;
      const row = event.target.closest<HTMLElement>("[data-invocation-id][data-located=true]");
      if (!drawer && !button.contains(event.target) && row?.dataset.invocationId !== journey.target.invocationId) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) context.visit(journey.target, origin, true);
    };
    document.addEventListener("keydown", escape, true);
    return () => document.removeEventListener("keydown", escape, true);
  }, [context, journey, origin, sessionId, childId]);
  if (!context || !journey || !origin || journey.target.sessionId !== sessionId || journey.target.childId !== childId) return null;
  const enabled = context.canVisit(origin);
  return <div className="flex shrink-0 items-center border-b border-(--color-hairline) px-3 py-1">
    <button ref={back} type="button" disabled={!enabled} onClick={() => context.visit(journey.target, origin, true)}
      className="flex min-h-7 items-center gap-1.5 rounded-(--radius-control-sm) px-2 text-(length:--font-size-small) text-(--color-foreground) hover:bg-(--color-hover) focus-visible:outline-2 focus-visible:outline-(--color-accent) disabled:text-(--color-faint)">
      <ArrowLeft size={15} strokeWidth={1.5} aria-hidden />{t(enabled ? "fileWrites.back" : "fileWrites.unavailable")}
    </button>
  </div>;
}
