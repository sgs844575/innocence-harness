import { memo, useId, useLayoutEffect, useRef, useState, type RefCallback } from "react";
import { CornerUpLeft } from "lucide-react";
import type { TaskRowClue } from "../../state/subagentRuns";
import { useFileWrite } from "../../state/fileWrites";
import type { CodeAppearance } from "./MarkdownView";
import type { ToolGroupingOptions } from "./toolGrouping";
import { HUMAN_DECISION_SOURCES, type ToolRowModel } from "./toolRows";
import { ToolGroupRow } from "./ToolGroupRow";
import { SearchExcerpt } from "./SearchExcerpt";
import { ToolOutput } from "./ToolOutput";
import { ToolRowSummary } from "./ToolRowSummary";
import { FileWriteReceipt } from "./FileWriteReceipt";
import { isFileMutation, relativeWritePath, successfulResult, writeDisplay, writeKind } from "./fileWritePresentation";
import { PermissionReceipt } from "./PermissionReceipt";
import { PrecheckDisplay } from "./PrecheckDisplay";
import { TaskRunLink } from "./TaskRunLink";
import { escapeTool, useToolExpansion, type ToolEntry, type ToolFocus, type ToolRowTarget } from "./useToolExpansion";

export { DiffBlock } from "./ToolOutput";
export type { ToolRowTarget } from "./useToolExpansion";

interface ToolOptions {
  t: (key: string) => string;
  code?: CodeAppearance;
  onOpenSubagent?: (clue: TaskRowClue) => void;
  onOpenFile?: (row: ToolRowModel) => void;
}

interface RowProps extends ToolOptions {
  row: ToolRowModel;
  expanded?: boolean;
  onChange?: (open: boolean) => void;
  onBack?: () => void;
  focus?: ToolFocus;
  rowRef?: RefCallback<HTMLElement>;
}

function Approval({ row, t, focus }: Pick<RowProps, "row" | "t" | "focus">) {
  if (!row.precheck && !row.permissionSource) return null;
  return <div className="tool-approval" tabIndex={-1} data-testid="tool-row-approval" role="group"
    aria-label={t(row.permissionSource ? "tool.group.approval" : "tool.group.precheck")}
    ref={focus?.where === "approval" ? focus.ref : undefined}>
    <PrecheckDisplay t={t} precheck={row.precheck} toolName={row.toolName} target={row.precheckTarget} />
    {row.precheck?.decision === "ask" && row.permissionSource && HUMAN_DECISION_SOURCES.has(row.permissionSource) &&
      <div data-testid="permission-precheck-human-decision" className="text-(length:--font-size-small) font-(--font-weight-emphasis) text-(--color-foreground-strong)">
        {t("chat.precheck.yourDecision")}
      </div>}
    <PermissionReceipt t={t} source={row.permissionSource} target={row.permissionTarget} note={row.permissionNote} />
  </div>;
}

/** 只有能确认调用身份的写操作需要订阅实时快照，普通工具与历史回放无需重绘。 */
export function ToolRow(props: RowProps) {
  return isFileMutation(props.row) && props.row.invocationId && !props.row.ambiguousWrite
    ? <WriteToolRow {...props} /> : <ToolRowBody {...props} />;
}

function WriteToolRow(props: RowProps) {
  const write = useFileWrite(props.row.invocationId);
  return <ToolRowBody {...props} write={write} />;
}

/** 单项调用保留自己的开合偏好；时间线里的状态由所在轨迹保存，折叠整组后可以卸载子项。 */
function ToolRowBody({ t, row, code, onOpenSubagent, onOpenFile, expanded, onChange, onBack, focus, rowRef, write }:
  RowProps & { write?: ReturnType<typeof useFileWrite> }) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const detail = useRef<HTMLDivElement>(null);
  const [manual, setManual] = useState<boolean>();
  const task = row.verbKey === "tool.verb.task";
  const kind = writeKind(row, write?.record);
  const relative = kind && relativeWritePath(write?.record?.relative ?? row.filePath);
  const display = kind ? writeDisplay(row, kind, relative, t("fileWrites.noTarget")) : row;
  const open = !task && (expanded ?? manual ?? (kind === "writing" || !onBack && !!(kind || row.previewRef)));
  const setOpen = onChange ?? setManual;
  const canPreview = !isFileMutation(row) || !kind && successfulResult(row);
  const openFile = !task && canPreview && row.filePath && onOpenFile ? () => onOpenFile(row) : undefined;
  // 时间线由其定位控制器处理分组与焦点。独立行只在收到新定位时接管一次。
  const reached = useRef(false);
  useLayoutEffect(() => {
    if (!write?.targeted) { reached.current = false; return; }
    if (reached.current || rowRef || focus || trigger.current?.closest("[hidden], [inert]")) return;
    if (!open) { setOpen(true); return; }
    reached.current = true;
    detail.current?.focus({ preventScroll: true });
    detail.current?.scrollIntoView?.({ block: "center", inline: "nearest" });
  }, [write?.targeted, open, setOpen, rowRef, focus]);
  // 独立预览收起保留已加载的缩略图；分组内不预取未展开的附件、命令输出和代码。
  const mount = open || (!onBack && !!(row.previewRef || row.isError));
  return <section ref={rowRef} tabIndex={task ? -1 : undefined} className="group/tool-row tool-row" data-testid="tool-row"
    data-row-key={row.rowKey} data-invocation-id={row.invocationId} data-located={focus || write?.targeted ? true : undefined}
    onKeyDown={event => {
      if (!open || !escapeTool(event)) return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus();
    }}>
    {task && onOpenSubagent
      ? <TaskRunLink t={t} row={row} onOpen={onOpenSubagent} />
      : <ToolRowSummary t={t} row={display} write={kind} id={id} open={open} toggleRef={trigger}
          onToggle={task ? undefined : () => setOpen(!open)} onFile={openFile} />}
    <Approval t={t} row={display} focus={focus} />
    {task && focus?.searchHit && <SearchExcerpt hit={focus.searchHit} t={t} />}
    {!task && <div id={id} className="acc-panel" data-open={open} aria-hidden={!open} inert={!open}>
      <div className="acc-panel-inner">
        {mount && <div className="tool-row-result" tabIndex={-1} data-testid={open ? "tool-row-result" : undefined}
          ref={focus?.where === "result" ? focus.ref : detail} role="group"
          aria-label={[display.toolName, display.filePath || display.title].filter(Boolean).join(" · ")}>
          {kind ? <>
            <FileWriteReceipt t={t} kind={kind} relative={relative} record={write?.record} activeOwner={!!write?.activeOwner}
              locate={write?.locate} approval={row.permissionSource} />
            {focus?.searchHit && <SearchExcerpt hit={focus.searchHit} t={t} />}
          </> : <ToolOutput t={t} row={row} code={code} onOpenFile={openFile} query={focus?.query} searchHit={focus?.searchHit} />}
          {onBack && <button type="button" onClick={onBack} data-testid="tool-group-back" className="tool-group-back">
            <CornerUpLeft size={13} strokeWidth={1.5} aria-hidden />{t("tool.group.back")}
          </button>}
        </div>}
      </div>
    </div>}
  </section>;
}

/** 每段工具调用只维护本轨迹的状态，不将定位目标当作审批或文件操作。 */
export const ToolTimeline = memo(function ToolTimeline({ rows, grouping, target, ...options }: ToolOptions & {
  rows: ToolRowModel[];
  grouping?: ToolGroupingOptions;
  target?: ToolRowTarget;
}) {
  const state = useToolExpansion(rows, grouping, target);
  const renderRow = (entry: ToolEntry, back?: () => void, groupId?: string) => (
    <ToolRow key={entry.key} row={entry.row} {...options} rowRef={state.rowRef} expanded={state.result(entry)}
      onChange={open => state.toggle(entry.key, open, groupId)} onBack={back} focus={state.focus(entry)} />
  );
  return <div className="tool-timeline" ref={state.root} onKeyDownCapture={event => {
    if (event.repeat && (event.key === "Enter" || event.key === " ") && event.target instanceof HTMLButtonElement) {
      event.preventDefault();
    }
  }}>
    {state.items.map(item => "entries" in item
      ? <ToolGroupRow key={"group:" + item.id} t={options.t} group={item}
          renderRow={(entry, back) => renderRow(entry, back, item.id)}
          open={state.open(item)} located={state.located(item)}
          onChange={open => state.expand(item.id, open)}
          onJump={(key, where) => state.reveal(key, item.id, where)} />
      : renderRow(item))}
  </div>;
});
