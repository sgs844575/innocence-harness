import { useId, useRef, type ReactNode } from "react";
import {
  ChevronRight, CircleSlash, CircleX, FileDiff, FileImage, FilePenLine, FolderSearch, LoaderCircle,
  ShieldCheck, SquareTerminal, Wrench,
} from "lucide-react";
import type { WriteRecord } from "../../../../shared/fileWrites";
import { useFileWriteRecords } from "../../state/fileWrites";
import { relativeWritePath, successfulResult, writeKind } from "./fileWritePresentation";
import { escapeTool, type ToolDestination, type ToolEntry, type ToolGroup } from "./useToolExpansion";
import "./toolFolding.css";

const icons = { explore: FolderSearch, terminal: SquareTerminal, changes: FileDiff, repeated: Wrench };
type Translate = (key: string) => string;

function summarize(entries: ToolEntry[], records: ReadonlyMap<string, WriteRecord>) {
  let failed = 0, cancelled = 0, running = 0, waiting = 0, additions = 0, deletions = 0;
  let failure: ToolEntry | undefined, cancellation: ToolEntry | undefined, preview: ToolEntry | undefined;
  let approval: ToolEntry | undefined, precheck: ToolEntry | undefined;
  let writing: { entry: ToolEntry; path?: string } | undefined;
  for (const entry of entries) {
    const { row } = entry;
    const record = row.invocationId && !row.ambiguousWrite ? records.get(row.invocationId) : undefined;
    const kind = writeKind(row, record);
    if (kind === "writing") {
      writing ??= { entry, path: relativeWritePath(record?.relative) };
    } else if (row.cancelled) {
      cancelled++;
      cancellation ??= entry;
    } else if (kind || row.isError) {
      failed++;
      failure ??= entry;
    } else if (row.waiting) waiting++;
    else if (row.running) running++;
    if (!kind && successfulResult(row)) {
      additions += row.additions ?? 0;
      deletions += row.deletions ?? 0;
    }
    if (row.previewRef) preview ??= entry;
    if (row.precheck) precheck ??= entry;
    if (row.permissionSource) approval ??= entry;
  }
  return { additions, deletions, failed, cancelled, running, waiting, writing, failure, cancellation, preview, approval, precheck };
}

export function ToolDelta({ additions = 0, deletions = 0 }: { additions?: number; deletions?: number }) {
  return additions > 0 || deletions > 0 ? <span className="tool-delta">
    {additions > 0 && <span className="tool-added">+{additions}</span>}
    {deletions > 0 && <span className="tool-deleted">−{deletions}</span>}
  </span> : null;
}

export function ToolGroupRow({ group, t, open, located, onChange, onJump, renderRow }: {
  group: ToolGroup;
  t: Translate;
  open: boolean;
  located: boolean;
  onChange: (value: boolean) => void;
  onJump: (key: string, where: ToolDestination) => void;
  renderRow: (entry: ToolEntry, back: () => void) => ReactNode;
}) {
  const toggle = useRef<HTMLButtonElement>(null);
  const id = useId();
  const { entries, category } = group;
  const records = useFileWriteRecords();
  const { running, waiting, writing, failure, cancellation, failed, cancelled, preview, approval, precheck, ...delta } = summarize(entries, records);
  const Icon = icons[category];
  const name = (category === "repeated" && entries[0]?.row.toolName) || t("tool.group." + category);
  const meta = t("tool.group.count").replace("{n}", String(entries.length)).replace("{name}", () => name);
  const back = () => {
    onChange(false);
    toggle.current?.focus();
  };
  const flag = (kind: string, entry: ToolEntry, Badge: typeof CircleX, jump: string, text: string) => {
    const label = t(jump) + " · " + text;
    return <button type="button" className="tool-flag" data-kind={kind} data-testid={"tool-group-" + kind}
      aria-label={label} title={label} aria-controls={id}
      onClick={() => onJump(entry.key, kind === "approval" || kind === "precheck" ? "approval" : "result")}>
      <Badge size={13} strokeWidth={1.5} aria-hidden />{text}
    </button>;
  };
  return <section className="group/tool-group tool-group" data-testid="tool-group" data-group-id={group.id}
    data-category={category} data-size={entries.length} data-located={located || undefined}
    onKeyDown={event => {
      if (!open || !escapeTool(event)) return;
      event.preventDefault();
      back();
    }}>
    <div className="tool-group-header">
      <button type="button" ref={toggle} className="tool-group-toggle" data-testid="tool-group-toggle"
        aria-label={meta} aria-expanded={open} aria-controls={id} title={name + " (" + entries.length + ")"}
        onClick={() => onChange(!open)}>
        <Icon size={16} strokeWidth={1.5} aria-hidden />
        <span className={running ? "truncate animated-gradient-text" : "truncate"}>{name}</span>
        <span className="tool-group-count">{entries.length}</span>
        <ToolDelta {...delta} />
        <span className="tool-arrow" aria-hidden
          title={t(open ? "tool.group.collapse" : "tool.group.expand").replace("{name}", () => name)}>
          <ChevronRight size={14} strokeWidth={1.5} />
        </span>
      </button>
      <div className="tool-flags">
        {failure && flag("failed", failure, CircleX, "tool.group.jumpFailed",
          t("tool.group.failures").replace("{n}", String(failed)))}
        {cancellation && flag("cancelled", cancellation, CircleSlash, "tool.group.jumpCancelled",
          t("tool.group.cancellations").replace("{n}", String(cancelled)))}
        {!open && writing && <button type="button" className="tool-flag tool-indicator write-group" data-testid="tool-group-writing"
          title={writing.path} aria-controls={id} onClick={() => onJump(writing.entry.key, "result")}>
          <FilePenLine size={14} strokeWidth={1.5} aria-hidden />{t("fileWrites.activeWriting")}
          {writing.path && <span className="tool-target">{writing.path}</span>}
        </button>}
        {running > 0 && <span className="tool-working" data-testid="tool-group-running">
          <LoaderCircle size={13} strokeWidth={1.5} aria-hidden />
          {t("tool.group.running").replace("{n}", String(running))}
        </span>}
        {waiting > 0 && <span className="tool-note">{t("tool.group.waiting").replace("{n}", String(waiting))}</span>}
        {approval && flag("approval", approval, ShieldCheck, "tool.group.jumpApproval", t("tool.group.approval"))}
        {precheck && precheck !== approval && flag(approval ? "precheck" : "approval", precheck, ShieldCheck,
          "tool.group.jumpPrecheck", t("tool.group.precheck"))}
        {preview && flag("preview", preview, FileImage, "tool.group.jumpPreview", t("tool.group.preview"))}
      </div>
    </div>
    <div id={id} className="acc-panel" data-testid="tool-group-children" data-open={open}
      aria-hidden={!open} inert={!open}>
      <div className="acc-panel-inner">
        {open && <div className="tool-group-body">{entries.map(entry => renderRow(entry, back))}</div>}
      </div>
    </div>
  </section>;
}
