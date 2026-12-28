import { Check, Circle, LoaderCircle } from "lucide-react";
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
    <div className={`scrollbar-thin w-full min-w-0 max-w-full overflow-auto rounded-xl bg-(--color-background) font-mono code-text leading-relaxed ${className}`}>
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

/** 终端卡：$ 命令摘要 + 输出。 */
function CommandBlock({ command, output }: { command?: string; output?: string }): React.JSX.Element {
  return (
    <div className="mb-2 space-y-3 rounded-xl border border-(--color-border) bg-(--color-panel) px-4 py-3">
      {command && (
        <div className="flex items-start gap-2">
          <span className="shrink-0 text-(--color-muted) select-none">$</span>
          <pre className="max-h-15 truncate font-sans text-(--color-foreground)" title={command}>{command}</pre>
        </div>
      )}
      {output && (
        <pre className="scrollbar-thin max-h-25 overflow-auto whitespace-pre font-mono code-text text-(--color-muted)">
          {output.length > 4000 ? `${output.slice(0, 4000)}…` : output}
        </pre>
      )}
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

function ResultText({ text, isError }: { text: string; isError: boolean }): React.JSX.Element {
  return (
    <pre
      className={`scrollbar-thin max-h-60 overflow-auto rounded-md p-2 font-mono code-text whitespace-pre ${
        isError ? "bg-(--color-tool-err)/10 text-(--color-tool-err)" : "bg-(--color-surface) text-(--color-foreground)"
      }`}
    >
      {text.length > 4000 ? `${text.slice(0, 4000)}…` : text}
    </pre>
  );
}

/** 仅负责展开区的输出展示，权限和点击路由由工具行管理。 */
export function ToolOutput({
  t, row, code, onOpenFile,
}: {
  t: (key: string) => string;
  row: ToolRowModel;
  code?: CodeAppearance;
  onOpenFile?: () => void;
}): React.JSX.Element {
  if (row.diff) {
    return (
      <>
        {row.isError && row.resultText && <ResultText text={row.resultText} isError />}
        <DiffBlock removed={row.diff.removed} added={row.diff.added} className="max-h-60" />
      </>
    );
  }
  if (row.command !== undefined) return <CommandBlock command={row.command} output={row.resultText} />;
  if (row.todos) return <TodoList todos={row.todos} />;
  if (row.previewRef) {
    if (isDocumentPreview(row.previewRef)) {
      return <DocumentPreview t={t} name={row.title} previewRef={row.previewRef} compact />;
    }
    return (
      <FileImagePreview
        key={row.previewRef.key}
        t={t}
        imageRef={row.previewRef}
        name={row.title}
        thumbnail
        onOpen={onOpenFile}
      />
    );
  }
  if (!row.resultText) {
    return row.running
      ? <div className="h-6 animate-pulse rounded-md bg-(--color-surface)" />
      : <div className="text-(--color-faint)">{t("tool.status.empty")}</div>;
  }
  if (row.verbKey === "tool.verb.read" && !row.isError) {
    return <FileCodeView source={row.resultText} filePath={row.filePath ?? row.title} code={code} numbered bounded />;
  }
  return <ResultText text={row.resultText} isError={row.isError} />;
}
