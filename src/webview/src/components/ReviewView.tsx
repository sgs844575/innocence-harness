// 停靠「更改」页：未暂存 / 已暂存双区文件清单，展开复用既有 unified diff 管线；
// 底部分支胶囊与两个提交动作都由宿主接管，避免第二套提交状态。
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronRight, File, FileCode, FileJson, FileText, GitBranch, Image as ImageIcon, LoaderCircle } from "lucide-react";
import type { ReviewFileDiffResult, ReviewFileEntry, ReviewScope } from "../../../shared/ipc";
import { BranchPickerPopover } from "./BranchPicker";
import { ChangeCounts } from "./ChangeCounts";
import { parseUnifiedPatch, type ReviewDiffHunk } from "./reviewDiff";
interface Props {
  t: (key: string) => string;
  /** 空串 = 未在项目中，按非仓库空态展示。 */
  workspaceRoot: string;
  reloadSignal?: unknown;
  loadFiles: (root: string, scope: ReviewScope) => Promise<{ files: ReviewFileEntry[] } | null>;
  loadDiff: (root: string, scope: ReviewScope, path: string) => Promise<ReviewFileDiffResult>;
  branch?: string | null;
  onStageAll?: () => Promise<void>;
  onOpenCommit?: (preset: "commit" | "commitPush") => void;
}
interface FileDiffState {
  loading: boolean;
  hunks?: ReviewDiffHunk[];
  untrackedText?: string;
}

interface ReviewResult {
  unstaged: ReviewFileEntry[] | null;
  staged: ReviewFileEntry[] | null;
}
function fileKind(path: string): "code" | "doc" | "config" {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (["json", "jsonc", "json5", "yaml", "yml", "toml", "ini", "css", "scss", "less"].includes(ext)) return "config";
  if (["md", "markdown", "txt", "log", "png", "jpg", "jpeg", "gif", "svg", "ico", "webp"].includes(ext)) return "doc";
  return "code";
}
function reviewFileIcon(path: string): typeof File {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (["json", "jsonc", "json5"].includes(ext)) return FileJson;
  if (["png", "jpg", "jpeg", "gif", "svg", "ico", "icns", "webp"].includes(ext)) return ImageIcon;
  if (["md", "markdown", "txt", "log"].includes(ext)) return FileText;
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "css", "html", "vue", "svelte", "py", "rs", "go", "java", "c", "cpp", "h"].includes(ext)) return FileCode;
  return File;
}
function DiffRows({ hunks }: { hunks: ReviewDiffHunk[] }): React.JSX.Element {
  return (
    <div className="scrollbar-thin w-full min-w-0 max-w-full overflow-auto rounded-(--radius-control) bg-(--color-background) font-mono code-text leading-relaxed">
      {hunks.map((hunk, hunkIndex) => (
        <div key={hunkIndex}>
          {hunkIndex > 0 && <div className="border-y border-(--color-hairline) px-2 py-0.5 text-(--color-faint) select-none">{hunk.header}</div>}
          {hunk.rows.map((row, rowIndex) => (
            <div key={rowIndex} className={`flex w-fit min-w-full ${row.type === "add" ? "diff-line-add" : row.type === "del" ? "diff-line-del" : ""}`}>
              <span className="w-9 shrink-0 pr-2 text-right text-(--color-faint) select-none">{row.oldNo ?? ""}</span>
              <span className="w-9 shrink-0 pr-2 text-right text-(--color-faint) select-none">{row.newNo ?? ""}</span>
              <span className="pr-3 whitespace-pre text-(--color-foreground)">{row.text}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
function FileDiff({ state, emptyText }: { state: FileDiffState; emptyText: string }): React.JSX.Element {
  if (state.loading) {
    return <div className="flex h-16 items-center justify-center"><LoaderCircle size={15} strokeWidth={1.5} className="animate-spin text-(--color-faint) motion-reduce:animate-none" aria-hidden /></div>;
  }
  if (state.untrackedText !== undefined) {
    const content = state.untrackedText.endsWith("\n") ? state.untrackedText.slice(0, -1) : state.untrackedText;
    return (
      <div className="scrollbar-thin w-full min-w-0 max-w-full overflow-auto rounded-(--radius-control) bg-(--color-background) font-mono code-text leading-relaxed">
        {content.split("\n").map((line, index) => (
          <div key={index} className="diff-line-add flex w-fit min-w-full">
            <span className="w-9 shrink-0 pr-2 text-right text-(--color-faint) select-none" />
            <span className="w-9 shrink-0 pr-2 text-right text-(--color-faint) select-none">{index + 1}</span>
            <span className="pr-3 whitespace-pre text-(--color-foreground)">{line}</span>
          </div>
        ))}
      </div>
    );
  }
  if (state.hunks && state.hunks.length > 0) return <DiffRows hunks={state.hunks} />;
  return <div className="py-1 text-[12px] text-(--color-faint)">{emptyText}</div>;
}
function FileRow({ t, file, state, onToggle }: {
  t: (key: string) => string;
  file: ReviewFileEntry;
  state?: FileDiffState;
  onToggle: () => void;
}): React.JSX.Element {
  const Icon = reviewFileIcon(file.path);
  const kind = fileKind(file.path);
  const open = state !== undefined;
  return (
    <li className="min-w-0">
      <button
        type="button"
        onClick={onToggle}
        aria-label={file.path}
        aria-expanded={open}
        className="flex min-h-8 w-full min-w-0 items-center gap-2 rounded-(--radius-control) px-2 py-1 text-left text-[13px] text-(--color-foreground) transition-colors hover:bg-(--color-hover)"
      >
        <Icon size={16} strokeWidth={1.5} className={`shrink-0 ${kind === "doc" ? "text-(--color-file-doc)" : kind === "config" ? "text-(--color-file-config)" : "text-(--color-file-code)"}`} aria-hidden />
        <span className="min-w-0 flex-1 truncate font-mono" title={file.path}>{file.path}</span>
        <span className="grid h-5 min-w-5 place-items-center rounded-(--radius-control) bg-(--color-surface) px-1 font-mono text-[12px] text-(--color-muted)" aria-hidden>
          {file.untracked ? "??" : "M"}
        </span>
        <ChangeCounts t={t} additions={file.additions} deletions={file.deletions} />
        <span className="grid size-6 shrink-0 place-items-center text-(--color-faint)" aria-hidden>
          <ChevronRight size={14} strokeWidth={1.5} className={`transition-transform duration-(--duration-fast) ease-(--ease-smooth-out) motion-reduce:transition-none ${open ? "rotate-90" : ""}`} />
        </span>
      </button>
      {open && <div className="px-1 pt-1 pb-2"><FileDiff state={state} emptyText={t("dock.review.noDiff")} /></div>}
    </li>
  );
}

export function ReviewView({
  t,
  workspaceRoot,
  reloadSignal = 0,
  loadFiles,
  loadDiff,
  branch,
  onStageAll,
  onOpenCommit,
}: Props): React.JSX.Element {
  const [result, setResult] = useState<ReviewResult | undefined>(undefined);
  const [refreshing, setRefreshing] = useState(false);
  const [staging, setStaging] = useState(false);
  const [expanded, setExpanded] = useState<Record<string, FileDiffState>>({});
  const [currentBranch, setCurrentBranch] = useState<string | null>(branch ?? null);
  const [branchError, setBranchError] = useState("");
  const loadFilesRef = useRef(loadFiles);
  const loadDiffRef = useRef(loadDiff);
  const requestRef = useRef(0);
  loadFilesRef.current = loadFiles;
  loadDiffRef.current = loadDiff;

  useEffect(() => setCurrentBranch(branch ?? null), [branch]);

  const refresh = useCallback(async () => {
    const request = ++requestRef.current;
    if (workspaceRoot.trim() === "") {
      setResult({ unstaged: null, staged: null });
      setRefreshing(false);
      return;
    }
    setRefreshing(true);
    const [unstaged, staged] = await Promise.all(
      (["unstaged", "staged"] as const).map((scope) => loadFilesRef.current(workspaceRoot, scope).catch(() => null)),
    );
    if (request !== requestRef.current) return;
    setResult({
      unstaged: unstaged?.files ?? null,
      staged: staged?.files ?? null,
    });
    setExpanded({});
    setRefreshing(false);
  }, [workspaceRoot]);

  useEffect(() => {
    void refresh();
    return () => {
      requestRef.current += 1;
    };
  }, [refresh, reloadSignal]);

  const toggleFile = (scope: ReviewScope, path: string): void => {
    const key = `${scope}:${path}`;
    if (expanded[key]) {
      setExpanded((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
      return;
    }
    setExpanded((prev) => ({ ...prev, [key]: { loading: true } }));
    void loadDiffRef.current(workspaceRoot, scope, path).then((diff) => {
      setExpanded((prev) => {
        if (!(key in prev)) return prev;
        const state: FileDiffState = { loading: false };
        if (diff?.kind === "patch") state.hunks = parseUnifiedPatch(diff.patch);
        if (diff?.kind === "untracked") state.untrackedText = diff.text;
        return { ...prev, [key]: state };
      });
    }).catch(() => {
      setExpanded((prev) => (key in prev ? { ...prev, [key]: { loading: false } } : prev));
    });
  };

  const stageAll = async (): Promise<void> => {
    if (!onStageAll || staging) return;
    setStaging(true);
    try {
      await onStageAll();
    } catch {
      // 宿主负责把暂存失败提示给用户；这里只保证状态复位并重拉真实列表。
    } finally {
      setStaging(false);
      await refresh();
    }
  };

  const files = result?.unstaged ?? result?.staged;
  const total = (result?.unstaged?.length ?? 0) + (result?.staged?.length ?? 0);
  const canStage = Boolean(onStageAll && result && result.unstaged && result.unstaged.length > 0 && !staging);
  const canCommit = Boolean(onOpenCommit && result && files !== null && workspaceRoot.trim() !== "");
  const branchInteractive = workspaceRoot.trim() !== "" && files !== null;
  const commitReason = !branchInteractive ? t("dock.review.notRepo") : !onOpenCommit ? t("dock.tile.unavailable") : undefined;
  const branchText = currentBranch ?? t("capsule.branch.unknown");
  const branchTrigger = (
    <button type="button" disabled={!branchInteractive} aria-description={!branchInteractive ? t("dock.review.notRepo") : undefined} title={branchText} className="flex h-7 min-w-0 flex-1 items-center gap-1 rounded-(--radius-pill) bg-(--color-surface) px-2 font-mono text-[12px] text-(--color-muted) hover:bg-(--color-hover) disabled:cursor-not-allowed">
      <GitBranch size={13} strokeWidth={1.5} className="shrink-0" aria-hidden />
      <span className="min-w-0 truncate">{branchText}</span>
      <ChevronDown size={12} strokeWidth={1.5} className="shrink-0 text-(--color-faint)" aria-hidden />
    </button>
  );

  return (
    <div data-testid="review-view" className="scrollbar-thin min-h-0 flex-1 overflow-y-auto p-4">
      <div className="mb-3 flex items-center gap-2">
        <h2 className="text-(length:--font-size-heading) font-semibold text-(--color-foreground-strong)">{t("dock.changes.title")}</h2>
        <span className="font-mono text-(length:--font-size-meta) text-(--color-faint)">{total}</span>
        {refreshing && <LoaderCircle size={13} strokeWidth={1.5} className="animate-spin text-(--color-faint) motion-reduce:animate-none" aria-hidden />}
      </div>
      <button
        type="button"
        onClick={() => void stageAll()}
        disabled={!canStage}
        aria-description={!onStageAll ? t("dock.tile.unavailable") : undefined}
        className="mb-3 p-0 text-[13px] text-(--color-accent) hover:underline hover:underline-offset-4 disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:no-underline"
      >
        {t("dock.changes.stageAll")}
      </button>
      {result === undefined ? (
        <div className="flex h-40 items-center justify-center"><LoaderCircle size={18} strokeWidth={1.5} className="animate-spin text-(--color-faint) motion-reduce:animate-none" aria-hidden /></div>
      ) : files === null ? (
        <div className="flex h-40 flex-col items-center justify-center gap-2 px-6 text-center">
          <FileText size={22} strokeWidth={1.3} className="text-(--color-faint)" aria-hidden />
          <span className="text-[13px] font-medium text-(--color-foreground)">{t("dock.review.notRepo")}</span>
          <span className="text-[12px] text-(--color-faint)">{t("dock.review.notRepoHint")}</span>
        </div>
      ) : total === 0 ? (
        <div className="flex h-40 flex-col items-center justify-center gap-2 px-6 text-center text-(--color-faint)">
          <Check size={22} strokeWidth={1.3} aria-hidden />
          <span className="text-[13px]">{t("dock.review.empty")}</span>
        </div>
      ) : (
        <>
          {Boolean(result.unstaged?.length) && (
            <section aria-label={t("dock.review.scope.unstaged")}>
              <ul className="flex flex-col gap-1">
                {result.unstaged?.map((file) => (
                  <FileRow key={file.path} t={t} file={file} state={expanded[`unstaged:${file.path}`]} onToggle={() => toggleFile("unstaged", file.path)} />
                ))}
              </ul>
            </section>
          )}
          {Boolean(result.staged?.length) && (
            <section aria-label={t("dock.review.scope.staged")} className="mt-4 border-t border-(--color-hairline) pt-3">
              <h3 className="mb-2 text-[12px] font-semibold text-(--color-faint)">{t("dock.review.scope.staged")}</h3>
              <ul className="flex flex-col gap-1">
                {result.staged?.map((file) => (
                  <FileRow key={file.path} t={t} file={file} state={expanded[`staged:${file.path}`]} onToggle={() => toggleFile("staged", file.path)} />
                ))}
              </ul>
            </section>
          )}
        </>
      )}
      {result !== undefined && (
        <div className="mt-4 border-t border-(--color-hairline) pt-3">
          <div className="flex items-center gap-2">
            {!branchInteractive ? branchTrigger : (
              <BranchPickerPopover
                t={t}
                root={workspaceRoot}
                current={currentBranch}
                onSwitched={(next) => {
                  setCurrentBranch(next);
                  setBranchError("");
                  void refresh();
                }}
                onError={setBranchError}
                trigger={branchTrigger}
              />
            )}
            <button type="button" disabled={!canCommit} aria-description={commitReason} onClick={() => onOpenCommit?.("commit")} className="h-7 shrink-0 rounded-(--radius-control) bg-(--color-raised) px-2.5 text-[13px] text-(--color-foreground) hover:bg-(--color-hover) disabled:cursor-not-allowed disabled:opacity-45">
              {t("commit.commit")}
            </button>
            <button type="button" disabled={!canCommit} aria-description={commitReason} onClick={() => onOpenCommit?.("commitPush")} className="h-7 shrink-0 rounded-(--radius-control) bg-(--color-brand) px-2.5 text-[13px] text-(--color-inverse) hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45">
              {t("commit.commitPush")}
            </button>
          </div>
          {branchError && <p role="alert" className="mt-2 text-[12px] text-(--color-tool-err)">{branchError}</p>}
        </div>
      )}
    </div>
  );
}
