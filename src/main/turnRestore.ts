import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { TaskCommandGit } from "@innocenceharness/task-core";
import { TURN_REVIEW_MAX_FILES, type StoredTurnReview, type TurnReviewStore } from "@innocenceharness/task-workspace";
import type {
  TurnReviewCommand, TurnReviewFailure, TurnReviewQuery, TurnReviewResult, TurnReviewSelection, TurnReviewView,
} from "../shared/turnReviewIpc";
import { captureExclusions } from "./turnReviewCapturePaths";
import {
  change, compareFile, decorateReview, eligible, error, selectedFiles, statusReader, type Entry, type Live,
} from "./turnRestoreFiles";

export interface TurnRestorePorts {
  withRecord<T>(query: TurnReviewQuery, use: (record: StoredTurnReview, store: TurnReviewStore) => Promise<T>): Promise<T | null>;
  current(query: TurnReviewQuery, record: StoredTurnReview): Promise<boolean>;
  permit(record: StoredTurnReview, paths: readonly string[], action: "read" | "preview" | "approve"): Promise<boolean>;
  apply: TaskCommandGit["applyAccepted"];
  withWorkspace<T>(workspaceRoot: string, run: () => Promise<T>): Promise<T>;
}

export interface TurnRestoreService {
  decorate(query: TurnReviewQuery, record: StoredTurnReview, view: TurnReviewView): Promise<TurnReviewView>;
  command(owner: number, command: TurnReviewCommand): Promise<TurnReviewResult>;
  discard(owner: number): void;
  dispose(): void;
}

type Ticket = TurnReviewSelection & { token: string; issued: number; identities: Map<string, string> };
type Slot = { ticket?: Ticket };
const lifetime = 2 * 60_000;
const id = (value: unknown) => typeof value === "string" && !!value.trim() && value.length <= 1024;
const fields = {
  prepare: ["version", "fileIds"], answer: ["ticket", "approve"], compare: ["version", "fileId"],
};

/** 只接受不透明引用，不接受额外路径、内容、哈希或授权规则。 */
function validCommand(request: TurnReviewCommand): boolean {
  if (!request || !id(request.sessionId) || !id(request.messageId) ||
      typeof request.action !== "string" || !Object.hasOwn(fields, request.action)) return false;
  const allowed = ["sessionId", "messageId", "action", ...fields[request.action]];
  if (Object.keys(request).length !== allowed.length || !allowed.every((key) => Object.hasOwn(request, key))) return false;
  if (request.action === "answer") return id(request.ticket) && typeof request.approve === "boolean";
  if (!id(request.version)) return false;
  if (request.action === "compare") return id(request.fileId);
  return Array.isArray(request.fileIds) && request.fileIds.length > 0 && request.fileIds.length <= TURN_REVIEW_MAX_FILES &&
    request.fileIds.every(id) && new Set(request.fileIds).size === request.fileIds.length;
}

interface Selection {
  query: TurnReviewQuery;
  record: StoredTurnReview;
  files: Entry[];
  identities: Map<string, string>;
  live: Live;
}

/** 每次核对整组，任何一项缺少权限、已被忽略或字节不合均不能启动写入。 */
async function check(
  ports: TurnRestorePorts, { query, record, files, live, identities }: Selection, phase?: "read" | "preview" | "approve",
  replacing = false,
): Promise<TurnReviewFailure | undefined> {
  const paths = files.map((file) => file.path);
  if (!live() || !await ports.current(query, record)) return "stale";
  if (phase && !await ports.permit(record, paths, phase)) return "denied";
  if (!live() || !await ports.current(query, record)) return "stale";
  if ((await captureExclusions(record.workspaceRoot, paths)).size) return "unavailable";
  const statusOf = statusReader(record.workspaceRoot, identities, replacing);
  for (const file of files) {
    const status = await statusOf(file);
    if (status !== "pending") return status;
  }
  if (!await ports.current(query, record) || !live()) return "stale";
}

async function commit(
  ports: TurnRestorePorts, selection: Selection, store: TurnReviewStore, onWrite: () => void,
): Promise<TurnReviewResult> {
  const { record, files, live } = selection;
  const { sessionId, routeId, turnId, workspaceRoot, version } = record;
  return ports.withWorkspace(workspaceRoot, async () => {
    let refusal = await check(ports, selection, "read");
    if (refusal) return error(refusal);
    let checked = false;
    let authorized = false;
    let started = false;
    const outcome = await store.restore({
      scope: { sessionId, routeId, turnId, workspaceRoot },
      version, paths: files.map((file) => file.path),
      async authorize() {
        if (checked || !live()) return false;
        checked = true;
        refusal = await check(ports, selection, "approve");
        authorized = !refusal;
        return authorized;
      },
      async apply(input) {
        if (!authorized || !live() || input.mode !== "baseline" || input.projectPath !== undefined || !input.guard ||
            input.root !== workspaceRoot || input.files.length !== files.length || input.files.some((file, index) =>
              file.path !== files[index].path || file.expectedHash !== files[index].afterHash ||
              file.restoreHash !== files[index].beforeHash)) throw new Error("Invalid restore scope");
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
    return (file: Entry) => createHmac("sha256", secret).update(JSON.stringify([
      query.messageId, record.sessionId, record.routeId, record.turnId, record.workspaceRoot, record.version,
      file.path, file.beforeHash, file.afterHash,
    ])).digest("base64url");
  }

  return {
    decorate(query, record, view) {
      return decorateReview(ports, query, record, view, keyFor(query, record), () => !disposed);
    },
    discard(owner) { owners.delete(owner); },
    dispose() { disposed = true; owners.clear(); },

    async command(owner, request) {
      if (disposed || !Number.isSafeInteger(owner) || owner < 0 || !validCommand(request)) return error("stale");
      const { action, sessionId, messageId } = request;
      const query = { sessionId, messageId };
      let issued: number | undefined;
      let identities = new Map<string, string>();
      let fileIds: string[];
      let version: string;
      if (action === "answer") {
        const ticket = owners.get(owner)?.ticket;
        if (!ticket || request.ticket !== ticket.token) return error("stale");
        // 同步消费，即使接下来刷新状态失败也不允许复用。
        owners.delete(owner);
        if (ticket.sessionId !== sessionId || ticket.messageId !== messageId) return error("stale");
        if (!request.approve) return { state: "cancelled" };
        ({ issued, fileIds, version, identities } = ticket);
      } else {
        version = request.version;
        fileIds = action === "prepare" ? [...request.fileIds] : [request.fileId];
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
          if (!live() || record.version !== version) return error("stale");
          if (record.files.some((file) => file.restoration === "uncertain")) return error("uncertain");
          if (!eligible(query, record)) return error("unavailable");
          const files = selectedFiles(record, fileIds, keyFor(query, record));
          if (!files) return error("stale");
          const selection = { query, record, files, live, identities };
          if (action === "answer") return commit(ports, selection, store, () => { writing = true; });
          if (action === "compare") return compareFile(ports, query, record, store, files[0], live);
          const failure = await check(ports, selection, "preview");
          if (failure) return error(failure);
          slot.ticket = { ...query, version, fileIds, identities, issued: Date.now(), token: randomUUID() };
          return {
            state: "approval", ticket: slot.ticket.token, workspaceRoot: record.workspaceRoot,
            files: files.map((file) => ({ path: file.path, change: change(file) })),
          };
        });
        if (!result || (!writing && !live())) return error("stale");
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
