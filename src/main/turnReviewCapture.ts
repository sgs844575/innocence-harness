import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs/promises";
import path from "node:path";
import type { RuntimeOptions } from "@innocenceharness/harness-electron";
import type { FsPluginConfig } from "@innocenceharness/tools-fs";
import {
  TURN_REVIEW_MAX_FILE_BYTES, TURN_REVIEW_MAX_FILES, TURN_REVIEW_MAX_TURN_BYTES,
  type TurnReviewInputFile, type TurnReviewIssue, type TurnReviewRecord, type TurnReviewScope,
} from "@innocenceharness/task-workspace";
import { CaptureProblem, captureBytes, capturePath, captureExclusions } from "./turnReviewCapturePaths";
import { appDataRoot } from "./appDataRoot";
import { turnReviewBoundary, type TurnReviewRoots } from "./turnReviewBoundary";

type RunWithTurn = NonNullable<RuntimeOptions["runWithTurn"]>;
type ObserveWrite = NonNullable<FsPluginConfig["observeWrite"]>;
type Write = Parameters<ObserveWrite>[0];
interface Entry {
  pending?: string;
  lastWrite?: string;
  blocked?: boolean;
  file?: TurnReviewInputFile;
}

function size(file?: TurnReviewInputFile) {
  return (file?.before?.length ?? 0) + (file?.after?.length ?? 0);
}

class TurnCapture {
  private open = true;
  private bytes = 0;
  private readonly entries = new Map<string, Entry>();
  private readonly observed = new Map<string, Entry | undefined>();
  private readonly issues = new Set<TurnReviewIssue>();
  private readonly canonical: Promise<string | undefined>;

  constructor(private readonly scope: TurnReviewScope, private readonly roots: TurnReviewRoots) {
    this.canonical = fs.realpath(scope.workspaceRoot).catch(() => undefined);
  }

  private async allows(relative: string): Promise<boolean> {
    const boundary = await turnReviewBoundary(this.roots, this.scope);
    return !!boundary && boundary.workspaceRoot === await this.canonical && boundary.allows(relative);
  }

  private discard(entry: Entry, issue: TurnReviewIssue): void {
    this.issues.add(issue);
    this.bytes -= size(entry.file);
    entry.blocked = true;
    entry.file = undefined;
    entry.pending = undefined;
  }

  /** 未经受支持文件工具核实的副作用（如命令）仅记录覆盖不完整。 */
  effect = (id: string, succeeded: boolean) => {
    if (!this.open) return;
    const entry = this.observed.get(id);
    if (!this.observed.delete(id)) this.issues.add("unverified");
    if (entry?.pending === id || (!succeeded && entry?.lastWrite === id)) this.discard(entry, "unverified");
  };

  async observe(write: Write) {
    if (!this.open) return;
    const { scope, target, workspaceRoot } = write;
    if (scope.taskId || scope.parentInvocationId || scope.sessionId !== this.scope.sessionId ||
        scope.routeId !== this.scope.routeId || path.relative(this.scope.workspaceRoot, workspaceRoot) !== "") {
      this.issues.add("unverified");
      return;
    }
    const id = scope.invocationId;
    if (this.observed.size < TURN_REVIEW_MAX_FILES) this.observed.set(id, undefined);
    let relative: string;
    try {
      relative = capturePath(this.scope.workspaceRoot, target);
    } catch {
      this.issues.add("ignored");
      return;
    }
    const key = process.platform === "win32" ? relative.toLowerCase() : relative;
    const entry = this.entries.get(key) ?? {};
    if (!this.entries.has(key) && this.entries.size >= TURN_REVIEW_MAX_FILES) {
      this.issues.add("limit");
      return;
    }
    this.entries.set(key, entry);
    if (this.observed.has(id)) this.observed.set(id, entry);
    if (entry.blocked) return;
    if (entry.pending) return this.discard(entry, "changed");
    entry.pending = id;
    try {
      return await this.prepare(entry, relative, write);
    } catch (error) {
      this.discard(entry, error instanceof CaptureProblem ? error.issue : "unverified");
    }
  }

  private async prepare(entry: Entry, relative: string, write: Write) {
    const root = this.scope.workspaceRoot;
    if (Buffer.byteLength(write.content) > TURN_REVIEW_MAX_FILE_BYTES ||
        (write.source === "edit" && Buffer.byteLength(write.previous) > TURN_REVIEW_MAX_FILE_BYTES)) {
      return this.discard(entry, "limit");
    }
    if (!await this.allows(relative)) return this.discard(entry, "ignored");
    const excluded = (await captureExclusions(root, [relative])).get(relative);
    if (excluded) return this.discard(entry, excluded);
    const before = await captureBytes(root, relative);
    if (!this.open || entry.blocked) return;
    if ((entry.file && (!entry.file.after || !before?.equals(entry.file.after))) ||
        (write.source === "edit" && !before?.equals(Buffer.from(write.previous)))) {
      return this.discard(entry, "changed");
    }
    const expected = Buffer.from(write.content);
    const source = write.source;
    return async (written: boolean) => {
      if (!this.open || entry.blocked) return;
      try {
        if (!written) return this.discard(entry, "unverified");
        if (!await this.allows(relative)) return this.discard(entry, "ignored");
        const after = await captureBytes(root, relative);
        if (!this.open || entry.blocked) return;
        if (!after?.equals(expected)) return this.discard(entry, "changed");
        const file: TurnReviewInputFile = entry.file ?? { path: relative, before, after, sources: [] };
        const total = this.bytes - size(entry.file) + (file.before?.length ?? 0) + after.length;
        if (total > TURN_REVIEW_MAX_TURN_BYTES) return this.discard(entry, "limit");
        file.after = after;
        if (!file.sources.includes(source)) file.sources.push(source);
        this.bytes = total;
        entry.file = file;
        entry.lastWrite = entry.pending;
      } catch (error) {
        this.discard(entry, error instanceof CaptureProblem ? error.issue : "unverified");
      } finally {
        entry.pending = undefined;
      }
    };
  }

  async finish(interrupted: boolean): Promise<TurnReviewRecord | undefined> {
    // 封口先于轮末异步核对。已脱离主调用的工作不能再写本轮，亦不能写下一轮。
    this.open = false;
    const entries = [...this.entries.values()];
    this.entries.clear();
    this.observed.clear();
    const workspaceRoot = await this.canonical;
    if (!workspaceRoot) return;
    if (interrupted) this.issues.add("interrupted");
    const candidates: TurnReviewInputFile[] = [];
    const boundary = await turnReviewBoundary(this.roots, this.scope);
    for (const { file, pending } of entries) {
      if (pending) this.issues.add("unverified");
      if (pending || !file) continue;
      try {
        if (!boundary || boundary.workspaceRoot !== workspaceRoot || !await boundary.allows(file.path)) {
          throw new CaptureProblem("ignored");
        }
        const final = await captureBytes(this.scope.workspaceRoot, file.path);
        if (!file.after || !final?.equals(file.after)) throw new CaptureProblem("changed");
        if (file.before === null || !final.equals(file.before)) candidates.push(file);
      } catch (error) {
        this.issues.add(error instanceof CaptureProblem ? error.issue : "unverified");
      }
    }
    // 重新按所属仓库批量核对本轮候选，无法核实的一组不影响其他仓库和普通目录。
    const excluded = await captureExclusions(this.scope.workspaceRoot, candidates.map((file) => file.path));
    for (const issue of excluded.values()) this.issues.add(issue);
    const files = candidates.filter((file) => !excluded.has(file.path));
    return { ...this.scope, workspaceRoot, files, issues: [...this.issues] };
  }
}

/** 同一个宿主实例向运行时和动态文件工厂提供端口，插件副本不依赖任何共享全局变量。 */
export function createTurnReviewCapture(
  save: (record: TurnReviewRecord) => Promise<void>, roots: TurnReviewRoots = { dataRoot: appDataRoot },
): {
  runWithTurn: RunWithTurn;
  observeWrite: ObserveWrite;
} {
  const active = new AsyncLocalStorage<TurnCapture>();
  return {
    observeWrite: (write) => active.getStore()?.observe(write),
    async runWithTurn({ signal, sessionId, turnId, routeId, workspaceRoot }, run) {
      const turn = new TurnCapture({ sessionId, turnId, routeId, workspaceRoot }, roots);
      let interrupted = true;
      try {
        const summary = await active.run(turn, () => run(turn.effect));
        interrupted = summary.aborted || summary.completion.aborted || summary.completion.finishReason === "error";
        return summary;
      } finally {
        try {
          const record = await turn.finish(interrupted || signal.aborted);
          if (record) await save(record);
        } catch {
          // 存储失败不能改变原始对话结果，错误载荷不进入日志。
        }
      }
    },
  };
}
