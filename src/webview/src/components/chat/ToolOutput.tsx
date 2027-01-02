import { Check, Circle, CircleX, LoaderCircle } from "lucide-react";
import type { SearchHit } from "../../../../shared/sessionSearchIpc";
import { SearchExcerpt, SearchText } from "./SearchExcerpt";
import { isDocumentPreview } from "../../../../shared/ipc";
import { DocumentPreview } from "./DocumentPreview";
import { FileCodeView } from "./FileCodeView";
import { FileImagePreview } from "./FileImagePreview";
import type { CodeAppearance } from "./MarkdownView";
import type { ToolRowModel } from "./toolRows";

/** diff 行块：14% 着色底 + 内嵌 3px 色条，等宽 +/− 前缀；不换行，横向滚动。
 *  导出给 dock 文件标签复用。
 *  高度由调用方经 className 控制：时间线展开区传 max-h-60 限高自滚动，
 *  dock 文件标签不传（面板自身布局）。 */
export function DiffBlock({
  removed,
  added,
  className = "",
}: {
  removed: string;
  added: string;
  className?: string;
}): React.JSX.Element {
  const removedLines = removed === "" ? [] : removed.split("\n");
  const addedLines = added === "" ? [] : added.split("\n");
  return (
    <div tabIndex={className ? 0 : undefined} className={`scrollbar-thin w-full min-w-0 max-w-full overflow-auto rounded-xl bg-(--color-background) font-mono code-text leading-relaxed ${className}`}>
      {removedLines.map((line, index) => (
        <div key={`d${index}`} className="diff-line-del w-fit min-w-full px-2.5 whitespace-pre">
          <span className="mr-2 inline-block w-3 text-(--color-diff-del) select-none">−</span>
          <span className="text-(--color-foreground)">{line}</span>
        </div>
      ))}
      {addedLines.map((line, index) => (
        <div key={`a${index}`} className="diff-line-add w-fit min-w-full px-2.5 whitespace-pre">
          <span className="mr-2 inline-block w-3 text-(--color-diff-add) select-none">+</span>
          <span className="text-(--color-foreground)">{line}</span>
        </div>
      ))}
    </div>
  );
}

/** todo 清单展开：状态图标 + 文案（完成划线、进行中最深）。 */
function TodoList({ todos }: { todos: NonNullable<ToolRowModel["todos"]> }): React.JSX.Element {
  return (
    <ul className="space-y-1 rounded-xl bg-(--color-surface) px-3 py-2">
      {todos.map((todo, index) => (
        <li key={index} className="flex min-w-0 items-center gap-2 py-1">
          {todo.status === "completed" ? (
            <Check size={14} className="size-3.5 shrink-0 text-(--color-tool-ok)" />
          ) : todo.status === "in_progress" ? (
            <LoaderCircle size={14} className="size-3.5 shrink-0 animate-spin text-(--color-accent)" />
          ) : (
            <Circle size={14} className="size-3.5 shrink-0 text-(--color-faint)" />
          )}
          <span
            className={`min-w-0 truncate ${
              todo.status === "completed"
                ? "text-(--color-faint) line-through"
                : todo.status === "in_progress"
                  ? "text-(--color-foreground)"
                  : "text-(--color-muted)"
            }`}
          >
            {todo.content}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** 只在明确定位的这条回执内高亮，保留原始大小写及换行。 */
function highlight(text: string, query?: string) {
  const needle = query?.trim().toLowerCase();
  if (!needle) return text;
  const folded = text.toLowerCase();
  const start = folded.indexOf(needle);
  if (start < 0) return text;
  // 少数字符转换大小写时会改变长度。按原文码点换回对应偏移，避免误标相邻字符。
  let from = start, to = start + needle.length;
  if (folded.length !== text.length) {
    let offset = 0, source = 0;
    for (const char of text) {
      if (offset <= start) from = source;
      source += char.length;
      offset += char.toLowerCase().length;
      if (offset >= start + needle.length) { to = source; break; }
    }
  }
  return <>{text.slice(0, from)}<mark>{text.slice(from, to)}</mark>{text.slice(to)}</>;
}

function ResultText({ text, query, error }: { text: string; query?: string; error: boolean }) {
  return <pre tabIndex={0} className="tool-result-text scrollbar-thin max-h-60 overflow-auto" data-error={error || undefined}>
    {highlight(text, query)}
  </pre>;
}

/** 输出按可滚动高度限制，原文不截断。搜索命中时展示对应的纯文本片段，不改写文件预览。 */
export function ToolOutput({
  t, row, code, onOpenFile, query, searchHit,
}: {
  t: (key: string) => string;
  row: ToolRowModel;
  code?: CodeAppearance;
  onOpenFile?: () => void;
  query?: string;
  searchHit?: SearchHit;
}): React.JSX.Element {
  if (searchHit) {
    const long = (row.resultText?.length ?? 0) > 8192;
    if (long || row.previewRef || !row.resultText) return <SearchExcerpt t={t} hit={searchHit} long={long} />;
    return <pre tabIndex={0} className="tool-result-text scrollbar-thin max-h-60 overflow-auto" data-error={row.isError || undefined}>
      <SearchText text={row.resultText} hit={searchHit} />
    </pre>;
  }
  if (row.cancelled) {
    return row.resultText ? <ResultText text={row.resultText} query={query} error={false} />
      : <span className="tool-note">{t("tool.result.stopped")}</span>;
  }
  if (row.waiting || row.running) {
    return <span className="tool-note">{t(row.waiting ? "tool.result.missing" : "tool.result.waiting")}</span>;
  }
  if (row.previewRef && !row.isError) {
    if (isDocumentPreview(row.previewRef)) {
      return <DocumentPreview t={t} name={row.title} previewRef={row.previewRef} compact />;
    }
    return <FileImagePreview key={row.previewRef.key} t={t} imageRef={row.previewRef}
      name={row.title} thumbnail onOpen={onOpenFile} />;
  }
  if (row.verbKey === "tool.verb.read" && row.resultText && !row.isError && !query) {
    return <FileCodeView source={row.resultText} filePath={row.filePath ?? row.title} code={code} numbered bounded />;
  }
  const diff = row.diff ?? row.attemptedDiff;
  return <>
    {row.isError && <div className="tool-failed tool-output-error">
      <CircleX size={14} strokeWidth={1.5} aria-hidden />{t("tool.result.error")}
    </div>}
    {row.command && <pre className="tool-command scrollbar-thin max-h-60 overflow-auto" tabIndex={0}>{row.command}</pre>}
    {row.resultText && <ResultText text={row.resultText} query={query} error={row.isError} />}
    {diff && row.isError && <span className="tool-note">{t("fileWrites.attempted")}</span>}
    {diff && <DiffBlock removed={diff.removed} added={diff.added} className="max-h-60" />}
    {row.todos && <TodoList todos={row.todos} />}
    {!row.resultText && !diff && !row.todos && <span className="tool-note">{t("tool.status.empty")}</span>}
  </>;
}
