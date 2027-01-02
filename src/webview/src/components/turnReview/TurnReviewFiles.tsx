import { ChevronRight, FileBox, FileCode2, FileImage, FilePenLine, FilePlus2, Search, X } from "lucide-react";
import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import type { TurnReviewFile, TurnReviewHunk } from "../../../../shared/turnReviewIpc";
import { ChangeCounts } from "../ChangeCounts";
import { FileCondition, FileMark, ReviewChoice, ReviewDecision } from "./TurnRestoreActions";
import type { TurnRestore } from "./useTurnRestore";
import { reviewFile, sourceLabel, type ReviewedFile, type Translate } from "./turnReviewModel";
import { fileDecision, hasHunkActions } from "./turnReviewSelection";

const HunkRows = memo(function HunkRows({ rows, start, addition }: { rows: string[]; start: number; addition: boolean }) {
  return rows.map((text, index) => (
    <div key={index} className={`turn-review-line ${addition ? "diff-line-add" : "diff-line-del"}`}>
      <span className="turn-review-number select-none">{start + index}</span>
      <span aria-hidden className="select-none font-medium">{addition ? "+" : "−"}</span>
      <span>{text}</span>
    </div>
  ));
});

export function ReviewDiff({ t, hunk, controls }: {
  t: Translate;
  hunk: ReviewedFile["hunks"][number];
  controls?: { file: TurnReviewFile; hunk: TurnReviewHunk; restore: TurnRestore };
}) {
  const { removed, added, oldStart, newStart } = hunk;
  const label = t("turnReview.line").replace("{n}", String(newStart));
  const covered = controls?.restore.selected.has(controls.file) && hasHunkActions(controls.file);
  return (
    <div className="turn-review-hunk">
      <div className="turn-review-meta mb-1 flex min-h-6 flex-wrap items-center gap-1">
        {controls && !covered && <ReviewChoice t={t} {...controls} />}
        <span>{label}</span>
        {covered && <span className="turn-review-tag">{t("turnReview.covered")}</span>}
        {controls && <ReviewDecision t={t} {...controls} />}
        <ChangeCounts t={t} additions={added.length} deletions={removed.length} className="turn-review-count ml-auto" />
      </div>
      <div className="turn-review-diff scrollbar-thin" role="group" tabIndex={0} aria-label={label}>
        <div className="min-w-full w-max">
          <HunkRows rows={removed} start={oldStart} addition={false} />
          <HunkRows rows={added} start={newStart} addition />
        </div>
      </div>
    </div>
  );
}

function FileRow({ t, row, open, toggle, focusRef, restore }: {
  t: Translate;
  row: ReviewedFile;
  open: boolean;
  toggle: () => void;
  focusRef?: Ref<HTMLButtonElement>;
  restore: TurnRestore;
}) {
  const detailId = useId();
  const { file, hunks } = row;
  const Icon = file.kind === "binary" ? FileImage : file.kind !== "text" ? FileBox :
    file.change === "created" ? FilePlus2 : FileCode2;
  return (
    <li className="min-w-0">
      <div className="flex min-h-10 items-center gap-1">
        <ReviewChoice t={t} file={file} restore={restore} />
        <button
          type="button" ref={focusRef} onClick={toggle} className="turn-review-button turn-review-file flex-1"
          aria-expanded={open} aria-controls={detailId} title={file.path} aria-label={file.path}
        >
          <Icon size={15} strokeWidth={1.5} aria-hidden className={file.kind === "text" ? "text-(--color-accent)" : "text-(--turn-review-muted)"} />
          <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
          {!open && <FileMark t={t} file={file} />}
          {!open && fileDecision(file) ? null : hunks.length > 0
            ? <ChangeCounts t={t} additions={row.additions} deletions={row.deletions} className="turn-review-count" />
            : <span className="turn-review-tag">{t(`turnReview.${file.kind === "text" ? file.change : file.kind}`)}</span>}
          <ChevronRight
            size={14} strokeWidth={1.5} aria-hidden
            className={`transition-transform duration-(--duration-fast) ease-(--ease-smooth-out) motion-reduce:transition-none ${open ? "rotate-90" : ""}`}
          />
        </button>
      </div>
      <div id={detailId} hidden={!open}>
        {open && <div className="flex min-w-0 flex-col gap-2 pt-1 pb-3">
          {file.path.length > 22 && <code className="turn-review-meta font-mono [overflow-wrap:anywhere]">{file.path}</code>}
          <div className="turn-review-meta flex flex-wrap items-center gap-2">
            <FilePenLine size={14} strokeWidth={1.5} aria-hidden />
            <span>{sourceLabel(file, t)}</span>
            <span className="turn-review-tag">{t(`turnReview.${file.change}`)}</span>
            <ReviewDecision t={t} file={file} restore={restore} />
          </div>
          <FileCondition t={t} file={file} restore={restore} />
          {hunks.length ? hunks.map((hunk, index) => (
            <ReviewDiff t={t} hunk={hunk} key={hunk.ref} controls={{ file, hunk: file.hunks[index]!, restore }} />
          )) : (
            <div role="note" className="turn-review-notice">
              <FileBox size={15} strokeWidth={1.5} aria-hidden />
              <span>{t("turnReview.noPreview")}{restore.enabled && file.status === "pending" && ` ${t("turnReview.fileOnly")}`}</span>
            </div>
          )}
        </div>}
      </div>
    </li>
  );
}

export function TurnReviewFiles({ t, files, focusPath, notices, restore }: {
  t: Translate;
  files: TurnReviewFile[];
  focusPath?: string;
  notices: React.ReactNode;
  restore: TurnRestore;
}) {
  const all = useMemo(() => files.map(reviewFile), [files]);
  const target = all.find((row) => row.file.path === focusPath);
  const [expanded, setExpanded] = useState(() => {
    const initial = focusPath === undefined ? all[0] : target;
    return new Set(initial ? [initial.file.path] : []);
  });
  const { filter: query, setFilter, input, clearFilter } = restore;
  const list = useRef<HTMLDivElement>(null);
  const focus = useRef<HTMLButtonElement>(null);
  const visible = all.filter((row) => restore.visible(row.file));
  const additions = visible.reduce((count, row) => count + row.additions, 0);
  const deletions = visible.reduce((count, row) => count + row.deletions, 0);

  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [query]);
  useLayoutEffect(() => {
    if (!focus.current) return;
    focus.current.focus({ preventScroll: true });
    focus.current.scrollIntoView?.({ block: "nearest" });
  }, [focusPath]);

  function toggle(path: string) {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }
  return <>
    <div className="turn-review-search">
      <Search size={14} strokeWidth={1.5} aria-hidden />
      <input
        ref={input} className="min-w-0 flex-1" spellCheck={false} autoComplete="off"
        aria-label={t("turnReview.filter")} placeholder={t("turnReview.filter")}
        value={query} disabled={restore.busy} onChange={(event) => setFilter(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !query || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.stopPropagation();
          event.preventDefault();
          if (!event.repeat) clearFilter();
        }}
      />
      {query && <button
        type="button" onClick={clearFilter} disabled={restore.busy} className="turn-review-button turn-review-icon"
        title={t("turnReview.clear")} aria-label={t("turnReview.clear")}
      ><X size={15} strokeWidth={1.5} aria-hidden /></button>}
    </div>
    <div className="turn-review-scroll scrollbar-thin" role="region" aria-label={t("turnReview.history")} ref={list}>
      {notices}
      <div className="turn-review-meta flex min-w-0 items-center justify-between gap-2" role="status">
        <span className="truncate">{t("turnReview.verified")} · {visible.length} / {all.length}</span>
        {visible.some((row) => row.hunks.length) &&
          <ChangeCounts t={t} additions={additions} deletions={deletions} className="turn-review-count" />}
      </div>
      {visible.length ? (
        <ul className="min-w-0 divide-y divide-(--color-hairline)">
          {visible.map((row) => <FileRow
            key={row.file.path} t={t} row={row} open={expanded.has(row.file.path)} restore={restore}
            toggle={() => toggle(row.file.path)} focusRef={row === target ? focus : undefined}
          />)}
        </ul>
      ) : (
        <div className="turn-review-empty">
          <Search size={20} strokeWidth={1.5} aria-hidden />
          {t("turnReview.noMatches")}
          <button type="button" className="turn-review-button turn-review-soft" onClick={clearFilter}>{t("turnReview.clear")}</button>
        </div>
      )}
    </div>
  </>;
}
