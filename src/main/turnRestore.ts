import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { TaskCommandGit } from "@innocenceharness/task-core";
import type { StoredTurnReview, TurnReviewStore } from "@innocenceharness/task-workspace";
import type {
  TurnReviewCommand, TurnReviewFailure, TurnReviewQuery, TurnReviewResult, TurnReviewSelection, TurnReviewView,
} from "../shared/turnReviewIpc";
import { captureExclusions } from "./turnReviewCapturePaths";
import {
  change, compareFile, decorateReview, eligible, error, safeDecisionPath, selectedFiles, statusReader, type Entry, type Live,
} from "./turnRestoreFiles";
import { copyCommand, resolveTargets, type RestoreTarget } from "./turnRestoreSelection";

export interface TurnRestorePorts {
  withRecord<T>(query: TurnReviewQuery, use: (record: StoredTurnReview, store: TurnReviewStore) => Promise<T>): Promise<T | null>;
  current(query: TurnReviewQuery, record: StoredTurnReview): Promise<boolean>;
  permit(record: StoredTurnReview, paths: readonly string[], action: "read" | "preview" | "approve"): Promise<boolean>;
  apply: TaskCommandGit["applyAccepted"];
  withWorkspace<T>(workspaceRoot: string, run: () => Promise<T>): Promise<T>;
}

export interface TurnRestoreService {
  decorate(query: TurnReviewQuery, record: StoredTurnReview, view: TurnReviewView, store?: TurnReviewStore): Promise<TurnReviewView>;
  command(owner: number, command: TurnReviewCommand): Promise<TurnReviewResult>;
  discard(owner: number): void;
  dispose(): void;
}

type Ticket = TurnReviewSelection & { token: string; issued: number; identities: Map<string, string> };
type Slot = { ticket?: Ticket };
const lifetime = 2 * 60_000;

interface Selection {
  query: TurnReviewQuery;
  record: StoredTurnReview;
  files: RestoreTarget[];
  identities: Map<string, string>;
  live: Live;
}

function scopeOf({ record, files }: Selection) {
  const { sessionId, routeId, turnId, workspaceRoot, version } = record;
  const parts = files.flatMap(({ path, refs }) => refs ? [{ path, refs }] : []);
  return {
    scope: { sessionId, routeId, turnId, workspaceRoot }, version, paths: files.map((file) => file.path),
    ...(parts.length > 0 && { parts }),
  };
}

/** 每次核对整组，任何一项缺少权限、已被忽略或字节不合均不能启动写入。 */
async function check(
  ports: TurnRestorePorts, { query, record, files, live, identities }: Selection,
  phase?: "read" | "preview" | "approve" | "decision", replacing = false,
): Promise<TurnReviewFailure | undefined> {
  const paths = files.map((file) => file.path);
  if (!live() || !await ports.current(query, record)) return "stale";
  if (phase && !await ports.permit(record, paths, phase === "decision" ? "read" : phase)) return "denied";
  if (!live() || !await ports.current(query, record)) return "stale";
  if ((await captureExclusions(record.workspaceRoot, paths)).size) return "unavailable";
  // 接受与重新审查只更新私有记录。手动编辑过的工作区字节不影响这两个决定。
  if (phase === "decision") {
    for (const file of files) if (!await safeDecisionPath(record.workspaceRoot, file)) return "unavailable";
  } else {
    const statusOf = statusReader(record.workspaceRoot, identities, replacing);
    for (const file of files) {
      const status = await statusOf(file, file.expectedHash);
      if (status !== "pending") return status;
    }
  }
  if (!await ports.current(query, record) || !live()) return "stale";
}

async function decide(
  ports: TurnRestorePorts, selection: Selection, store: TurnReviewStore, action: "accept" | "reopen",
): Promise<TurnReviewResult> {
  let refusal = await check(ports, selection, "decision");
  if (refusal) return error(refusal);
  let checked = false;
  let authorized = false;
  const result = await store.decide({
    ...scopeOf(selection), action,
    async authorize() {
      if (checked || !selection.live()) return false;
      checked = true;
      refusal = await check(ports, selection, "decision");
      authorized = !refusal;
      return authorized;
    },
    async revalidate() {
      if (!authorized) return false;
      refusal = await check(ports, selection, "decision");
      return !refusal;
    },
  });
  if (result === "accepted" || result === "reopened") {
    return authorized && result === (action === "accept" ? "accepted" : "reopened") ? { state: result } : error("failed");
  }
  return error(refusal ?? result);
}

async function commit(
  ports: TurnRestorePorts, selection: Selection, store: TurnReviewStore, onWrite: () => void,
): Promise<TurnReviewResult> {
  const { record, files, live } = selection;
  const { workspaceRoot } = record;
  return ports.withWorkspace(workspaceRoot, async () => {
    let refusal = await check(ports, selection, "read");
    if (refusal) return error(refusal);
    let checked = false;
    let authorized = false;
    let started = false;
    const outcome = await store.restore({
      ...scopeOf(selection),
      async authorize() {
        if (checked || !live()) return false;
        checked = true;
        refusal = await check(ports, selection, "approve");
        authorized = !refusal;
        return authorized;
      },
      async apply(input) {
        if (!authorized || !live() || input.mode !== "baseline" || input.projectPath !== undefined || !input.guard ||
            input.root !== workspaceRoot || input.files.length !== files.length || files.some((file, index) =>
              file.path !== input.files[index]?.path || file.expectedHash !== input.files[index].expectedHash ||
              file.restoreHash !== input.files[index].restoreHash)) throw new Error("Invalid restore scope");
        authorized = false;
        // 写入器接手前仍可能撤回审批、替换目录或将文件置为只读。
        refusal = await check(ports, selection);
        // 未决状态的持久化可能耗时。此处只复核最新拒绝规则，不再次授予许可。
        if (!refusal && !await ports.permit(record, files.map((file) => file.path), "preview")) refusal = "denied";
        if (!refusal && (!await ports.current(selection.query, record) || !live())) refusal = "stale";
        if (refusal) throw new Error("Restore unavailable");
        started = true;
        onWrite();
        const guard = input.guard;
        let preparing = true;
        return ports.apply({
          ...input,
          guard: {
            read: guard.read,
            active: live,
            async beforeReplace(name, first) {
              await guard.beforeReplace(name, first);
              const pending = first ? files : files.filter((file) => file.path === name);
              // 备份、同步临时文件和占用重试期间也可能撤销授权。已落盘项由写入器单独保护。
              refusal = await check(ports, { ...selection, files: pending }, "preview", !preparing);
              if (refusal || !live()) throw new Error("Restore unavailable");
              preparing = false;
            },
          },
        });
      },
    });
    if (outcome === "uncertain") return error("uncertain");
    if (outcome === "applied") return started ? { state: "applied" } : error("failed");
    if (!live()) return error("stale");
    return error(refusal ?? outcome);
  });
}

export function createTurnRestoreService(ports: TurnRestorePorts): TurnRestoreService {
  const secret = randomBytes(32);
  const owners = new Map<number, Slot>();
  let disposed = false;

  // 会话内展示编号只参与额外绑定；每次命令均重新读取真实清单并按服务端标识查找。
  function keyFor(query: TurnReviewQuery, record: StoredTurnReview) {
    return (file: Entry, ref?: string) => createHmac("sha256", secret).update(JSON.stringify([
      query.messageId, record.sessionId, record.routeId, record.turnId, record.workspaceRoot, record.version,
      file.path, file.beforeHash, file.afterHash, ref ?? null,
    ])).digest("base64url");
  }

  return {
    decorate(query, record, view, store) {
      return decorateReview(ports, query, record, view, keyFor(query, record), () => !disposed, store);
    },
    discard(owner) { owners.delete(owner); },
    dispose() { disposed = true; owners.clear(); },

    async command(owner, input) {
      if (disposed || !Number.isSafeInteger(owner) || owner < 0) return error("stale");
      const request = copyCommand(input);
      if (!request) return error("stale");
      const { action, sessionId, messageId } = request;
      const query = { sessionId, messageId };
      let issued: number | undefined;
      let identities = new Map<string, string>();
      let selected: TurnReviewSelection;
      if (action === "answer") {
        const ticket = owners.get(owner)?.ticket;
        if (!ticket || request.ticket !== ticket.token) return error("stale");
        // 同步消费，即使接下来刷新状态失败也不允许复用。
        owners.delete(owner);
        if (ticket.sessionId !== sessionId || ticket.messageId !== messageId) return error("stale");
        if (!request.approve) return { state: "cancelled" };
        ({ issued, identities } = ticket);
        selected = ticket;
      } else {
        selected = action === "compare" ? { ...query, version: request.version, fileIds: [request.fileId] } : request;
      }

      // 新的申请使同窗口之前的票据和尚未完成的核验同时失效。
      const slot: Slot = {};
      owners.set(owner, slot);
      const live = () => {
        const elapsed = issued === undefined ? 0 : Date.now() - issued;
        return owners.get(owner) === slot && elapsed >= 0 && elapsed < lifetime;
      };
      let writing = false;
      try {
        if (!live()) return error("stale");
        const result = await ports.withRecord<TurnReviewResult>(query, async (record, store) => {
          if (!live() || record.version !== selected.version) return error("stale");
          if (record.files.some((file) => file.restoration === "uncertain")) return error("uncertain");
          if (!eligible(query, record)) return error("unavailable");
          const key = keyFor(query, record);
          if (action === "compare") {
            const file = selectedFiles(record, selected.fileIds, key)?.[0];
            return file ? compareFile(ports, query, record, store, file, live) : error("stale");
          }
          const files = await resolveTargets(record, store, key, selected, action);
          if (!files) return error("stale");
          const selection = { query, record, files, live, identities };
          if (action === "answer") return commit(ports, selection, store, () => { writing = true; });
          if (action === "accept" || action === "reopen") return decide(ports, selection, store, action);
          const failure = await check(ports, selection, "preview");
          if (failure) return error(failure);
          slot.ticket = { ...selected, identities, issued: Date.now(), token: randomUUID() };
          return {
            state: "approval", ticket: slot.ticket.token, workspaceRoot: record.workspaceRoot,
            files: files.map((file) => ({ path: file.path, change: change(file), ...(file.hunks && { hunks: file.hunks }) })),
          };
        });
        if (!result) return error("stale");
        // 已原子提交的决定不能因回读、释放租约期间窗口关闭而误报为未生效。
        if (result.state === "accepted" || result.state === "reopened") return result;
        if (!writing && !live()) return error("stale");
        return result;
      } catch {
        slot.ticket = undefined;
        return error(writing ? "uncertain" : "failed");
      } finally {
        if (!slot.ticket && owners.get(owner) === slot) owners.delete(owner);
      }
    },
  };
}
