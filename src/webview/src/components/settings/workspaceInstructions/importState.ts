import type {
  InstructionImportError, InstructionImportPreview, InstructionSource, InstructionSourceList,
  WorkspaceInstructionsApi,
} from "../../../../../shared/workspaceInstructionsIpc";

export interface ImportResult {
  refresh: boolean;
  saved?: { operation: InstructionImportPreview["operation"]; destination: string };
}
export interface ImportView {
  files?: InstructionSourceList;
  source?: InstructionSource;
  proposal?: InstructionImportPreview;
  busy?: "loadingFiles" | "choosing" | "checking" | "saving";
  error?: InstructionImportError | "sourceListFailed";
  focus?: "first" | "source" | "cancel" | "external" | "recheck" | "retry";
}

export function requiresRefresh(error: ImportView["error"]) {
  return !!error && ["expired", "uncertain", "disabled", "readOnly", "unsafeTarget", "unavailable"].includes(error);
}

export function canRecheck(error: ImportView["error"]) {
  return !!error && ["sourceChanged", "targetChanged", "writeFailed", "busy"].includes(error);
}

function complete(review: InstructionImportPreview) {
  const paths = [review.ticket, review.source, review.destination];
  const counts = [review.priorLines, review.addedBytes, review.includedBytes, review.limit,
    review.before, review.after, review.truncated];
  return paths.every(value => typeof value === "string" && value.length > 0) &&
    counts.every(value => Number.isSafeInteger(value) && value >= 0) &&
    ["create", "append"].includes(review.operation) && review.addedBytes > 0 && review.limit > 0 &&
    review.includedBytes <= review.addedBytes && review.before <= review.limit && review.after <= review.limit &&
    Array.isArray(review.lost) && review.lost.every(file => typeof file === "string" && file.length > 0) &&
    Array.isArray(review.context) && Array.isArray(review.additions) &&
    review.additions.length > 0 && review.additions.length <= 4096 &&
    [...review.context, ...review.additions].every(line => typeof line?.text === "string" &&
      ["LF", "CRLF", "CR", "none"].includes(line.ending));
}

/** 票据仅在当前弹层里可确认一次。失败后的差异只供核对，离开时释放未消费的票据。 */
export function createImportState(api: WorkspaceInstructionsApi, previewId: string, finish: (result: ImportResult) => void) {
  let view: ImportView = { busy: "loadingFiles" };
  const subscribers = new Set<() => void>();
  const issued = new Set<string>();
  let active = false;
  let generation = 0;
  let ticket: string | undefined;

  function emit(next: ImportView) {
    view = next;
    for (const subscriber of subscribers) subscriber();
  }

  async function release(value = ticket) {
    if (!value) return;
    if (ticket === value) ticket = undefined;
    try { await api.decideInstructionImport(value, "cancel"); } catch { /* 主机仍将使过期的票据失效。 */ }
  }

  function exit(result: ImportResult) {
    generation++;
    active = false;
    void release();
    finish(result);
  }

  async function list() {
    const operation = ++generation;
    emit({ busy: "loadingFiles" });
    try {
      const result = await api.instructionSources(previewId);
      if (generation !== operation) return;
      if (result.ok) { emit({ files: result.value, focus: "first" }); return; }
      // 首次枚举使用原始预览，尚无来源可重核。目录已变时需重新取得预览。
      const error = result.reason === "targetChanged" ? "expired" : result.reason;
      emit({ error, focus: requiresRefresh(error) ? "cancel" : "retry" });
    } catch {
      if (generation === operation) emit({ error: "sourceListFailed", focus: "retry" });
    }
  }

  async function check(source: InstructionSource, previous?: InstructionImportPreview) {
    const operation = ++generation;
    const base = { files: view.files, source, proposal: previous };
    emit({ ...base, busy: "checking" });
    function fail(error: InstructionImportError) {
      const focus = previous ? canRecheck(error) ? "recheck" : "cancel" :
        base.files?.files.includes(source) ? "source" : "external";
      emit({ ...base, error, focus: requiresRefresh(error) ? "cancel" : focus });
    }
    try {
      const result = await api.previewInstructionImport(previewId, source.id);
      if (generation !== operation) {
        if (result.ok && !issued.has(result.value.ticket)) void release(result.value.ticket);
        return;
      }
      if (!result.ok) { fail(result.reason); return; }
      const next = result.value;
      if (issued.has(next.ticket)) { fail("expired"); return; }
      issued.add(next.ticket);
      if (!complete(next)) {
        void release(next.ticket);
        fail("incomplete");
        return;
      }
      ticket = next.ticket;
      emit({ ...base, proposal: next, focus: "cancel" });
    } catch {
      if (generation === operation) fail("incomplete");
    }
  }

  async function pick() {
    if (!active || view.busy || view.proposal || requiresRefresh(view.error) || !api.pickInstructionFile) return;
    const operation = ++generation;
    const files = view.files;
    emit({ files, busy: "choosing" });
    try {
      const result = await api.pickInstructionFile(previewId);
      if (generation !== operation) return;
      if (!result.ok) emit({ files, error: result.reason, focus: requiresRefresh(result.reason) ? "cancel" : "external" });
      else if (result.value) await check(result.value);
      else emit({ files, focus: "external" });
    } catch {
      if (generation === operation) emit({ files, error: "incomplete", focus: "external" });
    }
  }

  async function confirm() {
    const { proposal } = view;
    if (!active || view.busy || view.error || !proposal || !ticket || ticket !== proposal.ticket) return;
    const operation = ++generation;
    const consumed = ticket;
    ticket = undefined;
    emit({ ...view, busy: "saving" });
    try {
      const result = await api.decideInstructionImport(consumed, "confirm");
      if (generation !== operation) return;
      if (result.ok) {
        const { operation, destination } = proposal;
        exit({ refresh: true, saved: { operation, destination } });
      } else {
        emit({ ...view, busy: undefined, error: result.reason, focus: canRecheck(result.reason) ? "recheck" : "cancel" });
      }
    } catch {
      if (generation === operation) emit({ ...view, busy: undefined, error: "uncertain", focus: "cancel" });
    }
  }

  return {
    snapshot: () => view,
    subscribe(listener: () => void) { subscribers.add(listener); return () => { subscribers.delete(listener); }; },
    connect() {
      active = true;
      // 同一轮挂载可能先清理再连接。只让最终有效的连接占用主机的枚举锁。
      const start = ++generation;
      queueMicrotask(() => { if (start === generation) void list(); });
      return () => { generation++; active = false; void release(); };
    },
    reload() {
      if (active && !view.busy && !view.proposal && !requiresRefresh(view.error)) void list();
    },
    choose(source: InstructionSource) {
      if (active && !view.busy && !view.proposal && !requiresRefresh(view.error) &&
          view.files?.files.includes(source)) return check(source);
    },
    another() {
      if (!active || view.busy || !view.proposal || requiresRefresh(view.error)) return;
      void release();
      emit({ files: view.files, focus: "first" });
    },
    recheck() {
      if (active && !view.busy && view.proposal && view.source && canRecheck(view.error)) return check(view.source, view.proposal);
    },
    cancel() {
      if (active && !view.busy) exit({ refresh: requiresRefresh(view.error) });
    },
    pick, confirm,
  };
}

export type ImportStore = ReturnType<typeof createImportState>;
