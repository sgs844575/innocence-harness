import type { RefObject } from "react";
import {
  ArrowUpRight, Bot, ChevronRight, CircleX, FileImage, FilePenLine, FilePlus, FileText, FolderSearch, Image,
  ListTodo, LoaderCircle, Pencil, Search, ShieldCheck, SquareTerminal, Wrench,
} from "lucide-react";
import { isDocumentPreview } from "../../../../shared/ipc";
import { usePluginClients } from "../../state/pluginClients";
import { documentIconForName } from "./DocumentPreview";
import { ToolDelta } from "./ToolGroupRow";
import { successfulResult, type WriteKind } from "./fileWritePresentation";
import type { ToolRowModel } from "./toolRows";

type Translate = (key: string) => string;

function rowIcon(row: ToolRowModel) {
  switch (row.verbKey) {
    case "tool.verb.edit": return Pencil;
    case "tool.verb.write": return FilePlus;
    case "tool.verb.read":
      if (!row.previewRef) return FileText;
      return isDocumentPreview(row.previewRef) ? documentIconForName(row.title) : Image;
    case "tool.verb.glob": return FolderSearch;
    case "tool.verb.grep": return Search;
    case "tool.verb.bash": return SquareTerminal;
    case "tool.verb.todo": return ListTodo;
    case "tool.verb.task": return Bot;
    default: return Wrench;
  }
}

function RowStatus({ t, row, write }: { t: Translate; row: ToolRowModel; write?: WriteKind }) {
  if (write === "writing") return <span className="tool-working" role="status">
    <LoaderCircle size={13} strokeWidth={1.5} aria-hidden />{t("fileWrites.activeWriting")}
  </span>;
  if (write) return <span className="tool-note tool-failed">
    <CircleX size={14} strokeWidth={1.5} aria-hidden />{t("tool.status.failed")}
  </span>;
  if (row.cancelled) return <span className="tool-note">{t("tool.result.cancelled")}</span>;
  if (row.isError) return <span className="tool-note tool-failed underline decoration-dotted underline-offset-2"
    title={row.resultText?.slice(0, 200)}>{t("tool.status.failed")}</span>;
  if (row.waiting) return <span className="tool-note">{t("tool.result.missing")}</span>;
  if (row.running) return <span className="tool-working">
    <LoaderCircle size={13} strokeWidth={1.5} aria-hidden />{t("tool.result.active")}
  </span>;
  if (row.precheck || row.permissionSource) return <span className="tool-indicator">
    <ShieldCheck size={14} strokeWidth={1.5} aria-hidden />
    {t(row.permissionSource ? "tool.group.approval" : "tool.group.precheck")}
  </span>;
  if (row.previewRef) return <span className="tool-indicator">
    <FileImage size={14} strokeWidth={1.5} aria-hidden />{t("tool.group.preview")}
  </span>;
  return null;
}

/** 调用细节和文件定位是两个平级目标。扩展名称按真实标识展示，不分析名称中的动词。 */
export function ToolRowSummary({ t, row, write, id, open, toggleRef, onToggle, onFile }: {
  t: Translate;
  row: ToolRowModel;
  write?: WriteKind;
  id: string;
  open: boolean;
  toggleRef: RefObject<HTMLButtonElement | null>;
  onToggle?: () => void;
  onFile?: () => void;
}) {
  const card = usePluginClients().toolCardFor(row.toolName);
  const Icon = write === "writing" ? FilePenLine : rowIcon(row);
  const custom = row.verbKey === "tool.verb.default";
  const verb = card?.title || (custom && row.toolName) || t(row.verbKey);
  const target = row.filePath || row.title;
  const showName = custom && !!row.toolName && row.toolName !== verb && row.toolName !== target;
  const description = [t(open ? "tool.result.hide" : "tool.result.show"), verb, target, showName && row.toolName]
    .filter(Boolean).join(" · ");
  const title = target && target !== verb ? <span className="tool-target" title={!onFile ? target : undefined}>
    {row.filePath && row.title && target.endsWith(row.title)
      ? <>{target.slice(0, -row.title.length)}<span>{row.title}</span></>
      : target}
  </span> : null;
  const counts = successfulResult(row) && <ToolDelta additions={row.additions} deletions={row.deletions} />;
  return <div className="group/tool-summary tool-row-line">
    <button type="button" ref={toggleRef} className="tool-row-toggle" data-testid="tool-row-toggle"
      onClick={onToggle} disabled={!onToggle} title={onToggle ? t("tool.preview") : target}
      aria-label={onToggle ? t("tool.preview") : undefined}
      aria-description={description} aria-expanded={onToggle ? open : undefined} aria-controls={onToggle ? id : undefined}>
      <span className="tool-verb" title={verb}>
        <Icon size={15} strokeWidth={1.5} aria-hidden />
        <span className={row.running ? "truncate animated-gradient-text" : "truncate"}>{verb}</span>
      </span>
      {!onFile && title}
      {!onFile && counts}
      {onToggle && <span className="tool-arrow" aria-hidden><ChevronRight size={13} strokeWidth={1.5} /></span>}
    </button>
    {onFile && <button type="button" className="tool-row-file" data-testid="tool-row-file"
      aria-label={t("tool.openFile")} aria-description={row.filePath} title={row.filePath} onClick={onFile}>
      {title}{counts}<ArrowUpRight size={12} strokeWidth={1.5} aria-hidden />
    </button>}
    {showName && <span className="tool-extra truncate" title={row.toolName}>{row.toolName}</span>}
    {row.detail && !row.filePath && <span className="tool-extra truncate" title={row.detail}>{row.detail}</span>}
    <RowStatus t={t} row={row} write={write} />
  </div>;
}
