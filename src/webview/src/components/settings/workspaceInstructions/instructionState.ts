import type {
  InstructionMode, InstructionSession, InstructionSessionRef, InstructionView, WorkspaceInstructionsApi,
} from "../../../../../shared/workspaceInstructionsIpc";
import type { ImportResult } from "./importState";

export type DiskPreview = Extract<InstructionView, { state: "preview" }>;
export interface InspectionView {
  mode: InstructionMode;
  phase: "loading" | "ready" | "failed" | "expired";
  sessions: InstructionSession[];
  current: InstructionSessionRef | null;
  selected?: InstructionSession;
  result?: InstructionView;
  importing?: boolean;
  saved?: ImportResult["saved"];
  refreshed?: boolean;
}

export const refOf = ({ sessionId, createdAt }: InstructionSessionRef): InstructionSessionRef => ({ sessionId, createdAt });
export const identity = (chat: InstructionSessionRef) => JSON.stringify([chat.sessionId, chat.createdAt]);
const matches = (a: InstructionSessionRef, b: InstructionSessionRef) =>
  a.sessionId === b.sessionId && a.createdAt === b.createdAt;

export function writable(view: InspectionView) {
  return view.mode === "preview" && view.phase === "ready" && view.result?.state === "preview" &&
    !view.result.blocked && !!view.result.previewId;
}

/** 刷新可重查目录，但已经选定的会话只能沿用同一份创建身份。 */
export function createInstructionReader(api: WorkspaceInstructionsApi | undefined, initial: string | null) {
  let view: InspectionView = { mode: "actual", phase: "loading", sessions: [], current: null };
  const watchers = new Set<() => void>();
  let active = false;
  let request = 0;
  let catalog = false;
  let selected: string | InstructionSessionRef | null = initial;

  function emit(next: InspectionView) {
    view = next;
    for (const listener of watchers) listener();
  }

  async function load(mode: InstructionMode, options: { refresh?: boolean; saved?: ImportResult["saved"] } = {}) {
    if (!active) return;
    const id = ++request;
    let { current, sessions } = view;
    const saved = options.saved;
    emit({ mode, current, sessions, selected: view.selected, phase: "loading", saved });
    try {
      if (!api) throw new Error();
      if (!catalog || options.refresh) {
        const next = await api.instructionSessions();
        if (id !== request) return;
        sessions = next;
        catalog = true;
        if (typeof selected === "string") {
          const candidates = next.filter(item => item.sessionId === initial);
          current = candidates.length === 1 ? refOf(candidates[0]) : null;
          selected = current;
          if (!current) {
            emit({ mode, current, sessions, phase: sessions.length ? "expired" : "ready" });
            return;
          }
        } else {
          const pinned = current;
          if (pinned && !next.some(item => matches(item, pinned))) current = null;
        }
      }
      const target = selected;
      const chat = target && typeof target !== "string" ? sessions.find(s => matches(s, target)) : undefined;
      if (!chat) {
        emit({ mode, current, sessions, phase: target ? "expired" : "ready", saved });
        return;
      }
      const base = { mode, current, sessions, selected: chat, saved };
      emit({ ...base, phase: "loading" });
      const result = await api.readInstructions(refOf(chat), mode);
      if (request !== id) return;
      // 不以磁盘检查代替实际证据，反向也不能用历史数据开启写入。
      if (mode === "actual" && result.state === "preview" ||
        mode === "preview" && !["preview", "disabled", "unavailable"].includes(result.state)) throw new Error();
      emit({ ...base, phase: "ready", result, refreshed: options.refresh && !saved });
    } catch {
      if (request === id) emit({ ...view, phase: "failed" });
    }
  }

  return {
    snapshot: () => view,
    subscribe(listener: () => void) {
      watchers.add(listener);
      return () => { watchers.delete(listener); };
    },
    connect(mode: InstructionMode) {
      active = true;
      const start = ++request;
      queueMicrotask(() => { if (start === request) void load(mode); });
      return () => { active = false; request++; };
    },
    tab(mode: InstructionMode) {
      if (!view.importing && view.mode !== mode) void load(mode);
    },
    choose(value: string) {
      if (view.importing) return;
      const chat = view.sessions.find(item => identity(item) === value);
      if (!chat) return;
      selected = refOf(chat);
      view = { ...view, selected: chat };
      void load(view.mode);
    },
    refresh() {
      if (!view.importing && view.phase !== "loading") void load(view.mode, { refresh: true });
    },
    openImport() {
      if (active && writable(view) && !view.importing) emit({ ...view, importing: true, saved: undefined, refreshed: false });
    },
    finishImport(result: ImportResult) {
      if (!active || !view.importing) return;
      if (result.refresh) void load("preview", { saved: result.saved });
      else emit({ ...view, importing: false });
    },
    dismiss() { emit({ ...view, saved: undefined, refreshed: false }); },
  };
}

export type InstructionReader = ReturnType<typeof createInstructionReader>;
