import { instructionPath, instructionScope } from "./scope";
import { sessionScratchDir } from "../sessionScratch";
import { defaultDataRoot } from "../userDataRoot";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { PluginFactoryContext } from "@innocenceharness/harness-electron";
import type { Session } from "../../shared/ipc";
import type {
  InstructionImportError, InstructionImportPreview, InstructionMode, InstructionOutcome,
  InstructionSessionRef, InstructionSource, InstructionSourceList, InstructionView,
} from "../../shared/workspaceInstructionsIpc";
import { sessionDisplayLabel } from "../sessionDisplayLabel";
import { createInstructionEvidence } from "./evidence";
import { instructionHistory } from "./history";
import { instructionImportEngine } from "./importEngine";
import type { InstructionImportEngine, InstructionImportPlan, InstructionImportTarget } from "./importContract";
import {
  allowedRoot, injectionKind, ownsRoot, resolveOwner, withInstructionLease,
  type InstructionOwner, type InstructionOwnerPorts,
} from "./owner";

export interface InstructionClient {
  document: object;
  current(): boolean;
  pick(root: string): Promise<string | null>;
}
export interface InstructionHostPorts extends InstructionOwnerPorts {
  sessions(): Session[];
  transcript(sessionId: string, routeId: string): string | null;
}
interface Preview {
  id: string;
  owner: InstructionOwner;
  client: InstructionClient;
  abort: AbortController;
  target?: InstructionImportTarget;
  paths: ReadonlyMap<string, string>;
  external?: InstructionSource;
  plan?: { ticket: string; value: InstructionImportPlan };
  pending: boolean;
}
function rejected(reason: InstructionImportError) {
  return { ok: false, reason } as const;
}
const expired = rejected("expired");

export function createInstructionHost(ports: InstructionHostPorts, engine: InstructionImportEngine = instructionImportEngine) {
  const evidence = createInstructionEvidence();
  let active: Preview | undefined;
  let disposed = false;
  let saving: { sessionId: string; work: Promise<InstructionOutcome<null>> } | undefined;

  function invalidate(document?: object) {
    if (document && active?.client.document !== document) return;
    const previous = active;
    active = undefined;
    previous?.abort.abort();
  }
  const live = (p: Preview) => !disposed && active === p && !p.abort.signal.aborted &&
    p.client.current() && ownsRoot(ports, p.owner);
  const find = (client: InstructionClient, id: string) =>
    active && active.id === id && active.client.document === client.document && live(active) ? active : undefined;

  async function inspect(p: Preview): Promise<InstructionView> {
    const { owner, abort } = p;
    const unavailable = { state: "unavailable" as const };
    if (!live(p) || !await allowedRoot(ports, owner) || !live(p)) return unavailable;
    const { root, kind: rootKind } = owner;
    const builtin = await ports.inspector(root);
    if (!live(p)) return unavailable;
    if (typeof builtin !== "function") return { state: builtin };
    const scope = instructionScope(root, owner.task, ports.worktreeDir);
    const inspect: typeof builtin = (input, opts) => builtin(input, { ...opts, ...scope });
    const signal = abort.signal;
    const snapshot = await inspect(root, { signal });
    if (!live(p) || snapshot.report.root !== root) return unavailable;
    const target: InstructionImportTarget = {
      root, snapshot, inspect, signal,
      excludedRoots: [defaultDataRoot(), ports.dataRoot(), ports.cacheRoot?.() ?? ""].filter(Boolean),
      active: () => live(p),
      async verify() {
        return live(p) && !ports.blocked(owner.sessionId) && await allowedRoot(ports, owner) &&
          await ports.inspector(root) === builtin && live(p);
      },
      withWorkspace: run => withInstructionLease(ports, owner, signal, run),
    };
    const blocked = await engine.blocked(target);
    if (!live(p) || await ports.inspector(root) !== builtin || !live(p)) return unavailable;
    p.target = blocked ? undefined : target;
    return { state: "preview", previewId: p.id, rootKind, report: structuredClone(snapshot.report), blocked };
  }

  async function read(client: InstructionClient, ref: InstructionSessionRef, mode: InstructionMode): Promise<InstructionView> {
    const unavailable = { state: "unavailable" as const };
    if (disposed || !client.current() || saving) return unavailable;
    invalidate();
    const owner = resolveOwner(ports, ref);
    if (!owner) return unavailable;
    if (mode === "actual") {
      const result = await instructionHistory(owner, ports.transcript(owner.sessionId, owner.routeId), owner.started);
      return !disposed && client.current() && ownsRoot(ports, owner) ? result : unavailable;
    }
    const preview: Preview = {
      client, owner, id: randomUUID(), abort: new AbortController(), pending: false, paths: new Map(),
    };
    active = preview;
    try { return await inspect(preview); }
    catch { return unavailable; }
  }

  async function access<T>(
    client: InstructionClient, id: string, run: (p: Preview, target: InstructionImportTarget) => Promise<InstructionOutcome<T>>,
  ): Promise<InstructionOutcome<T>> {
    const p = find(client, id);
    if (!p?.target) return expired;
    if (p.pending || saving) return rejected("busy");
    p.pending = true;
    p.plan = undefined;
    try {
      if (!await p.target.verify()) return expired;
      const result = await run(p, p.target);
      return live(p) ? result : expired;
    } catch { return rejected("unavailable"); }
    finally { p.pending = false; }
  }

  function sources(client: InstructionClient, id: string) {
    return access<InstructionSourceList>(client, id, async (p, target) => {
      p.paths = new Map();
      p.external = undefined;
      const result = await engine.sources(target);
      if (!result.ok) return result;
      p.paths = result.value.paths;
      return { ok: true, value: result.value.list };
    });
  }

  function pick(client: InstructionClient, id: string) {
    return access<InstructionSource | null>(client, id, async (p, target) => {
      p.external = undefined;
      const file = await client.pick(target.root);
      if (!file) return { ok: true, value: null };
      if (!path.isAbsolute(file) || !await target.verify()) return expired;
      p.external = { id: randomUUID(), name: file };
      return { ok: true, value: p.external };
    });
  }

  function prepare(client: InstructionClient, id: string, sourceId: string) {
    return access<InstructionImportPreview>(client, id, async p => {
      const file = p.external?.id === sourceId ? p.external.name : p.paths.get(sourceId);
      if (!file) return expired;
      // 重新核对也必须重读候选和所有受影响层，不能重新激活旧票据。
      const refreshed = await inspect(p);
      if (refreshed.state !== "preview") return expired;
      if (refreshed.blocked || !p.target) return rejected(refreshed.blocked ?? "unavailable");
      const plan = await engine.prepare(p.target, file);
      if (!plan.ok) return plan;
      if (!live(p)) return expired;
      const ticket = randomUUID();
      p.plan = { ticket, value: plan.value };
      return { ok: true, value: { ...plan.value.preview, ticket } };
    });
  }

  async function decide(client: InstructionClient, ticket: string, decision: "confirm" | "cancel"): Promise<InstructionOutcome<null>> {
    const p = active;
    if (saving || !p || client.document !== p.client.document || !p.plan || p.plan.ticket !== ticket) return expired;
    const plan = p.plan.value;
    p.plan = undefined;
    if (!live(p)) return expired;
    if (decision === "cancel") return { ok: true, value: null };
    if (decision !== "confirm" || p.pending || ports.blocked(p.owner.sessionId)) return rejected("busy");
    const work = Promise.resolve().then(() => plan.commit());
    saving = { sessionId: p.owner.sessionId, work };
    try {
      const result = await work;
      if ((result.ok || result.reason === "uncertain") && p === active) invalidate();
      return result;
    } catch {
      invalidate();
      return rejected("uncertain");
    } finally { saving = undefined; }
  }

  return {
    read, sources, pick, prepare, decide, invalidate,
    record: evidence.record,
    surface(context: PluginFactoryContext) {
      const { sessionId, taskId, routeId, currentMessageId } = context;
      const session = ports.ready(sessionId) && ports.session(sessionId) || undefined;
      const identity = { sessionId, routeId, taskId: taskId ?? "", createdAt: session?.createdAt ?? -1 };
      const kind = session && injectionKind(context, session);
      const handle = taskId ? ports.task(taskId, routeId) : undefined;
      const instructionRoot = instructionPath(context.workspaceRoot);
      const current = () => {
        if (disposed || !ports.ready(sessionId) || !session || ports.session(sessionId)?.createdAt !== identity.createdAt) return false;
        if (taskId) return !!handle && ports.task(taskId, routeId) === handle &&
          handle.taskId === taskId && handle.sessionId === sessionId && handle.routeId === routeId &&
          handle.workspaceRoot === context.workspaceRoot;
        return !ports.persistedTask(sessionId) && !ports.binding(sessionId) &&
          (session.workspaceRoot || ports.fallback() || sessionScratchDir(sessionId)) === context.workspaceRoot;
      };
      return {
        isContinuationSession: () => !!context.continuation,
        instructionRootCurrent: current,
        instructionRoot, ...instructionScope(instructionRoot, handle, ports.worktreeDir),
        onInstructionsAppended: session && kind && currentMessageId ? evidence.capture(identity, instructionRoot,
          kind, () => {
            if (!current()) return;
            return currentMessageId();
          }) : undefined,
      };
    },
    sessions() {
      if (disposed) return [];
      return ports.sessions().map(s => ({
        sessionId: s.id, createdAt: s.createdAt, title: sessionDisplayLabel(s.title) ?? s.id,
        project: s.workspaceRoot ? sessionDisplayLabel(path.basename(s.workspaceRoot)) : undefined,
      }));
    },
    busy: (id?: string) => !!saving && (!id || saving.sessionId === id),
    async dispose() {
      disposed = true;
      invalidate();
      await saving?.work.catch(() => {});
    },
  };
}
export type InstructionHost = ReturnType<typeof createInstructionHost>;
