import fs from "node:fs/promises";
import path from "node:path";
import {
  TURN_REVIEW_MAX_FILES, TURN_REVIEW_MAX_TURN_BYTES, projectTurnReview, resolveWorkspaceFile, sha256Bytes, turnReviewDiff,
  type StoredTurnReview, type TurnReviewStore,
} from "@innocenceharness/task-workspace";
import type { TurnReviewFailure, TurnReviewFile, TurnReviewQuery, TurnReviewResult, TurnReviewView } from "../shared/turnReviewIpc";
import type { TurnRestorePorts } from "./turnRestore";
import { captureBytes, captureExclusions, capturePath } from "./turnReviewCapturePaths";

export type Entry = StoredTurnReview["files"][number];
export type FileKey = (file: Entry, ref?: string) => string;
export type Live = () => boolean;
export const error = (reason: TurnReviewFailure): TurnReviewResult => ({ state: "error", reason });

export function change(file: Entry): TurnReviewFile["change"] {
  return file.beforeHash === null ? "created" : file.afterHash === null ? "deleted" : "modified";
}

function blocked(issues: TurnReviewView["issues"]): boolean {
  // 被过滤掉的来源不影响其他经逐次核实的文件；整轮截断或中断则不得写入。
  return issues.some((issue) => issue !== "unverified" && issue !== "changed" && issue !== "ignored");
}

export function eligible(query: TurnReviewQuery, record: StoredTurnReview): boolean {
  return query.sessionId === record.sessionId && record.routeId === "main" && !!record.turnId &&
    !record.turnId.startsWith("fork_") && !!record.version &&
    record.files.length > 0 && record.files.length <= TURN_REVIEW_MAX_FILES &&
    new Set(record.files.map((file) => file.path)).size === record.files.length &&
    !blocked(record.issues) && !record.files.some((file) => file.restoration === "uncertain");
}

function candidate(root: string, file: Entry): boolean {
  if (file.restoration !== undefined || file.beforeHash === file.afterHash || !file.sources.length ||
      !file.sources.every((source) => source === "write" || source === "edit")) return false;
  try {
    return capturePath(root, resolveWorkspaceFile(root, file.path)) === file.path;
  } catch {
    return false;
  }
}

export function selectedFiles(record: StoredTurnReview, ids: string[], key: FileKey): Entry[] | null {
  const byId = new Map(record.files.map((file) => [key(file), file]));
  const selected: Entry[] = [];
  for (const id of ids) {
    const file = byId.get(id);
    if (!file || !candidate(record.workspaceRoot, file)) return null;
    selected.push(file);
  }
  return selected;
}

/** 在现有归档读事务内重建，始终核对原件和轮末两份字节。 */
export async function projection(store: TurnReviewStore, file: Entry) {
  if (!file.beforeHash || !file.afterHash || file.accepted || file.restoration) return null;
  try {
    const before = await store.content(file.beforeHash);
    const after = await store.content(file.afterHash);
    return { before, after, ...projectTurnReview(file, before, after) };
  } catch {
    return null;
  }
}

/** 父路径由忽略检查逐段核实。决定不读取现场正文，允许缺失和手改，拒绝链接与设备。 */
export async function safeDecisionPath(root: string, file: Entry): Promise<boolean> {
  try {
    const stat = await fs.lstat(resolveWorkspaceFile(root, file.path));
    return stat.isFile() && stat.nlink === 1;
  } catch (failure) {
    return (failure as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** 更名替换仅要求目录可写，不能据此覆盖只读原件。不存在的目标须检查最近的上级目录。 */
export async function writableIdentity(root: string, file: Pick<Entry, "path" | "afterHash">): Promise<string | undefined> {
  const target = resolveWorkspaceFile(root, file.path);
  const identity: bigint[] = [];
  if (file.afterHash !== null) {
    const stat = await fs.lstat(target, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || !(stat.mode & 0o222n)) return;
    await fs.access(target, fs.constants.W_OK);
    identity.push(stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs);
  }
  // 校验弹窗等待期间发生的同名目录替换，包括同字节副本和原本未创建的上级目录。
  let writable = false;
  for (let dir = path.dirname(target); ; dir = path.dirname(dir)) {
    const parent = await fs.lstat(dir, { bigint: true }).catch((failure) => {
      if (!writable && dir !== root && (failure as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw failure;
    });
    if (!parent) continue;
    if (!parent.isDirectory()) return;
    if (!writable) {
      if (!(parent.mode & 0o222n)) return;
      await fs.access(dir, fs.constants.W_OK);
      writable = true;
    }
    identity.push(parent.dev, parent.ino);
    if (dir === root) return identity.join(":");
    if (dir === path.dirname(dir)) return;
  }
}

/** 同批次顺序核对，防止轮末小文件后来同时增长到单文件上限。 */
export function statusReader(root: string, identities?: Map<string, string>, replacing = false) {
  let remaining = TURN_REVIEW_MAX_TURN_BYTES;
  return async (file: Entry, expectedHash = file.afterHash): Promise<"pending" | "conflict" | "unavailable"> => {
    try {
      const bytes = await captureBytes(root, file.path, remaining);
      remaining -= bytes?.byteLength ?? 0;
      if ((bytes === null ? null : sha256Bytes(bytes)) !== expectedHash) return "conflict";
      const identity = await writableIdentity(root, file);
      if (!identity) return "unavailable";
      const previous = identities?.get(file.path);
      // 进入逐项写入后，写入器会独占创建缺失的父目录并核验其身份。
      // 原有的全部目录仍须匹配，审批时则不允许有任何新目录。
      if (previous && previous !== identity &&
          !(replacing && file.afterHash === null && identity.endsWith(":" + previous))) return "conflict";
      identities?.set(file.path, identity);
      return "pending";
    } catch {
      return "unavailable";
    }
  };
}

async function readable(ports: TurnRestorePorts, record: StoredTurnReview, paths: string[]) {
  if (!paths.length || await ports.permit(record, paths, "read")) return paths;
  const allowed: string[] = [];
  if (paths.length > 1) {
    for (const name of paths) if (await ports.permit(record, [name], "read")) allowed.push(name);
  }
  return allowed;
}

/** 即使当前只读，也保留原始历史所对应的已处理标记。 */
function historyFile(file: TurnReviewFile, entry: Entry, uncertain: boolean): TurnReviewFile {
  const decisions = new Map(entry.hunkDecisions?.map(({ ref, state }) => [ref, state]));
  const hunks = file.hunks.map((hunk) => {
    const status = decisions.get(hunk.ref);
    return status ? { ...hunk, status } : hunk;
  });
  const all = (state: "accepted" | "restored") => hunks.length > 1 && hunks.every((hunk) => hunk.status === state);
  const status = entry.restoration === "restored" || all("restored") ? "restored" :
    entry.accepted || all("accepted") ? "accepted" : uncertain ? "unavailable" : undefined;
  return { ...file, hunks, ...(status && { status }) };
}

async function actionable(
  entry: Entry, file: TurnReviewFile, key: FileKey, statusOf: ReturnType<typeof statusReader>, store?: TurnReviewStore,
): Promise<TurnReviewFile> {
  const unavailable: TurnReviewFile = { ...file, status: "unavailable" };
  const split = !entry.accepted && file.kind === "text" && file.change === "modified" && file.hunks.length > 1;
  const original = split && store ? await projection(store, entry) : null;
  // 历史有区块决定时，预览缺失也不能退回整文件操作。
  if (entry.hunkDecisions && !original) return unavailable;
  if (original && (original.hunks.length !== file.hunks.length || original.hunks.some((hunk, i) =>
    hunk.ref !== file.hunks[i].ref || hunk.newStart !== file.hunks[i].newStart))) return unavailable;
  const expectedHash = original ? sha256Bytes(original.expected) : entry.afterHash;
  const status = file.status === "accepted" ? "accepted" : await statusOf(entry, expectedHash);
  if (status === "unavailable") return unavailable;
  return {
    ...file, status, id: key(entry),
    ...(status === "conflict" && { comparable: true }),
    hunks: file.hunks.map((hunk) => original && hunk.status !== "restored"
      ? { ...hunk, id: key(entry, hunk.ref) } : hunk),
  };
}

/** 不再打开归属锁。只在已有历史差异上附加当前状态，终值和工作区正文均不下发。 */
export async function decorateReview(
  ports: TurnRestorePorts, query: TurnReviewQuery, record: StoredTurnReview, view: TurnReviewView,
  key: FileKey, live: Live, store?: TurnReviewStore,
): Promise<TurnReviewView> {
  const { version: _version, ...history } = view;
  const original = history.files.map(({ id: _id, status: _status, comparable: _comparable, hunks, ...fields }) => ({
    ...fields, hunks: hunks.map(({ id: _key, status: _decision, ...hunk }) => hunk),
  }));
  const base = { ...history, files: original };
  if (history.state !== "recorded" || history.inherited || query.sessionId !== record.sessionId ||
      record.files.length !== original.length || record.files.some((file, i) =>
        file.path !== original[i]?.path || change(file) !== original[i]?.change)) return base;
  const uncertain = record.files.some((file) => file.restoration === "uncertain");
  const readonly: TurnReviewView = {
    ...base,
    issues: uncertain ? [...new Set([...history.issues, "uncertain" as const])] : history.issues,
    files: original.map((file, i) => historyFile(file, record.files[i], uncertain)),
  };
  try {
    if (blocked(readonly.issues) || !eligible(query, record) || !live() || !await ports.current(query, record)) return readonly;
    const candidates = record.files.filter((file) => candidate(record.workspaceRoot, file));
    const allowed = await readable(ports, record, candidates.map((file) => file.path));
    const excluded = await captureExclusions(record.workspaceRoot, allowed);
    if (!live() || !await ports.current(query, record)) return readonly;
    const files: TurnReviewFile[] = [];
    const statusOf = statusReader(record.workspaceRoot);
    for (const [i, file] of record.files.entries()) {
      const item = readonly.files[i];
      if (item.status === "restored") files.push(item);
      else if (!allowed.includes(file.path) || excluded.has(file.path) ||
          (item.status === "accepted" && !await safeDecisionPath(record.workspaceRoot, file))) {
        files.push(item.status === "accepted" ? item : { ...item, status: "unavailable" });
      } else files.push(await actionable(file, item, key, statusOf, store));
    }
    if (!await ports.current(query, record) || !live()) return readonly;
    return { ...base, files, ...(files.some((file) => file.id) && { version: record.version }) };
  } catch {
    return readonly;
  }
}

/** 对比许可仅覆盖这一条路径；算出差异后再次核对它，不能返回已过期的工作区正文。 */
export async function compareFile(
  ports: TurnRestorePorts, query: TurnReviewQuery, record: StoredTurnReview, store: TurnReviewStore, file: Entry, live: Live,
): Promise<TurnReviewResult> {
  const { workspaceRoot } = record;
  const paths = [file.path];
  async function read() {
    if (!live() || !await ports.current(query, record)) return error("stale");
    if (!await ports.permit(record, paths, "read")) return error("denied");
    if ((await captureExclusions(workspaceRoot, paths)).size) return error("unavailable");
    if (!await ports.current(query, record) || !live()) return error("stale");
    return captureBytes(workspaceRoot, file.path).catch(() => error("unavailable"));
  }
  const current = await read();
  if (current && "state" in current) return current;
  if (file.accepted) return error("stale");
  const original = file.hunkDecisions ? await projection(store, file) : null;
  if (file.hunkDecisions && !original) return error("unavailable");
  if (original && file.hunkDecisions?.length === original.hunks.length &&
      file.hunkDecisions.every((item) => item.state === file.hunkDecisions![0].state)) return error("stale");
  const expectedHash = original ? sha256Bytes(original.expected) : file.afterHash;
  if ((current === null ? null : sha256Bytes(current)) === expectedHash) return error("stale");
  const recorded = original?.expected ?? (file.afterHash === null ? null : await store.content(file.afterHash));
  const diff = turnReviewDiff(file.path, recorded, current);
  const latest = await read();
  if (latest && "state" in latest) return latest;
  if ((latest === null ? current !== null : !current || !latest.equals(current)) ||
      !await ports.current(query, record) || !live()) return error("stale");
  const partial = file.hunkDecisions?.some((entry) => entry.state === "restored");
  return { state: "comparison", path: file.path, ...diff, ...(partial && { partial: true }) };
}
