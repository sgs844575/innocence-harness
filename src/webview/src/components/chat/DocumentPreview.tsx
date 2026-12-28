import { memo, useEffect, useState } from "react";
import { FileSpreadsheet, FileText, Presentation, TriangleAlert } from "lucide-react";
import { isDocumentPreview, type ContentRef, type DocumentPreviewData } from "../../../../shared/ipc";
import { api } from "../../lib/ipc";

type Translate = (key: string) => string;
type Workbook = Extract<DocumentPreviewData, { kind: "table" }>;
type TextDocument = Exclude<DocumentPreviewData, Workbook>;
interface PreviewProps {
  t: Translate;
  previewRef: ContentRef;
  name?: string;
  compact?: boolean;
}

/** 只供已有文档快照选图标，文件名不参与内容类型判定。 */
export function documentIconForName(name: string): typeof FileText {
  if (/\.(xlsx?|csv|tsv)$/i.test(name)) return FileSpreadsheet;
  if (/\.pptx$/i.test(name)) return Presentation;
  return FileText;
}

const focus = "focus-visible:outline-(length:--focus-ring-width) focus-visible:outline-offset-[calc(-1*var(--focus-ring-width))] focus-visible:outline-(--color-accent)";
const viewer = `scrollbar-thin isolate min-h-0 min-w-0 max-w-full overflow-auto overscroll-contain rounded-(--radius-pop) border ${focus}`;
const paragraph = "whitespace-pre-wrap [overflow-wrap:anywhere]";

function Status({ text, error = false }: { text: string; error?: boolean }): React.JSX.Element {
  return <div role="status" className={error ? "text-(--color-tool-err)" : "text-(--color-faint)"}>{text}</div>;
}

function TextPreview({ t, data, name }: { t: Translate; data: TextDocument; name: string }): React.JSX.Element {
  const { kind, sections } = data;
  if (!sections.some((section) => section.text.trim())) {
    return <Status text={t(kind === "pdf" ? "tool.documentScan" : "tool.documentEmpty")} />;
  }
  return (
    <div
      role="region"
      aria-label={name}
      tabIndex={0}
      className={`${viewer} divide-y divide-(--color-border) border-(--color-border) bg-(--color-surface) leading-[1.75]`}
    >
      {kind === "document" ? (
        <section className="space-y-2 px-4 py-3">
          {sections.map(({ text }, index) => <p className={paragraph} key={index}>{text}</p>)}
        </section>
      ) : sections.map(({ number, text }, index) => (
        <section key={index} className="px-4 py-3">
          <div className="mb-1 text-(length:--font-size-meta) font-(--font-weight-medium) text-(--color-muted)">
            {t(kind === "slides" ? "tool.documentSlide" : "tool.documentPage").replace("{n}", String(number))}
          </div>
          <div className="space-y-2">
            {text.split("\n").map((line, i) => <p className={paragraph} key={i}>{line}</p>)}
          </div>
        </section>
      ))}
    </div>
  );
}

/** 从 0 开始的列下标对应 A、B、…、Z、AA、AB 等列标题。 */
function columnName(index: number): string {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + (n - 1) % 26) + name;
  }
  return name;
}

const cell = "h-8 border-r border-b border-(--color-markdown-table-border) px-3 py-1 whitespace-pre last:border-r-0";
const heading = `${cell} sticky bg-(--color-markdown-table-header) text-center font-mono text-(length:--font-size-meta) font-(--font-weight-regular) text-(--color-muted)`;
const ROW_BATCH = 24;

/** 仅挂载选中的表。会话中先展示数屏，靠近底部再追加，避免回放时一次生成全部单元格。 */
const Sheet = memo(function Sheet({ rows, label, compact }: {
  rows: string[][];
  label: string;
  compact: boolean;
}): React.JSX.Element {
  const [count, setCount] = useState(compact ? ROW_BATCH : rows.length);
  const columns = Array.from({ length: rows.reduce((n, row) => Math.max(n, row.length), 0) }, (_, i) => columnName(i));
  return (
    <div
      role="region"
      aria-label={label}
      tabIndex={0}
      className={`${viewer} border-(--color-markdown-table-border) bg-(--color-markdown-table)`}
      onScroll={({ currentTarget }) => {
        const { scrollTop, scrollHeight, clientHeight } = currentTarget;
        if (count < rows.length && scrollHeight - scrollTop <= 2 * clientHeight) setCount(count + ROW_BATCH);
      }}
      onKeyDown={(event) => { if (event.key === "End") setCount(rows.length); }}
    >
      <table aria-label={label} aria-rowcount={rows.length + 1} className="min-w-full border-separate border-spacing-0 text-left tabular-nums">
        <thead>
          <tr>
            <th scope="col" className={`${heading} top-0 left-0 z-30`} />
            {columns.map((col) => <th key={col} scope="col" className={`${heading} top-0 z-20`}>{col}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.slice(0, count).map((row, i) => (
            <tr key={i} className="last:[&>*]:border-b-0">
              <th scope="row" className={`${heading} left-0 z-10`}>{i + 1}</th>
              {columns.map((col, j) => {
                const value = row[j] ?? "";
                const numeric = value.trim() !== "" && Number.isFinite(Number(value));
                return <td key={col} className={numeric ? `${cell} text-right` : cell}>{value}</td>;
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
});

function TablePreview({ t, data, compact }: { t: Translate; data: Workbook; compact: boolean }): React.JSX.Element {
  const [selected, setSelected] = useState(0);
  const sheet = data.sheets[selected];
  const labels = data.sheets.map(({ name }, i) => name || t("tool.documentSheet").replace("{n}", String(i + 1)));
  return (
    <>
      {labels.length > 1 && (
        <div role="group" aria-label={t("tool.documentSheets")} className="scrollbar-thin flex shrink-0 gap-1 overflow-x-auto pb-2">
          {labels.map((label, index) => (
            <button
              type="button"
              key={index}
              title={label}
              aria-pressed={index === selected}
              onClick={() => setSelected(index)}
              className={`h-7 max-w-full shrink-0 truncate rounded-(--radius-control) px-2 text-(length:--font-size-small) text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) aria-pressed:bg-(--color-selected) aria-pressed:text-(--color-foreground-strong) ${focus}`}
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {sheet?.rows.some((row) => row.some((value) => value.trim())) ? (
        <Sheet key={selected} label={labels[selected]!} rows={sheet.rows} compact={compact} />
      ) : <Status text={t("tool.documentEmpty")} />}
    </>
  );
}

function PreviewSnapshot({ t, previewRef, compact = false, name }: PreviewProps): React.JSX.Element {
  const [data, setData] = useState<DocumentPreviewData | null>();
  useEffect(() => {
    let current = true;
    async function load() {
      try {
        const snapshot = await api.readDocumentPreview(previewRef.key);
        if (current) setData(snapshot ?? null);
      } catch {
        if (current) setData(null);
      }
    }
    void load();
    return () => { current = false; };
  }, [previewRef.key]);
  if (data === undefined) return <Status text={t("sidebar.files.loading")} />;
  if (data === null) return <Status error text={t("tool.documentUnavailable")} />;
  return (
    <div className={`flex min-h-0 min-w-0 max-w-full flex-col text-(length:--font-size-ui) leading-(--line-height-small) text-(--color-foreground) ${compact ? "max-h-60" : "flex-1"}`}>
      {data.truncated && (
        <div role="status" className="mb-2 flex shrink-0 items-center gap-2 text-(length:--font-size-small) text-(--color-muted)">
          <TriangleAlert size={14} strokeWidth={1.5} aria-hidden className="shrink-0 text-(--color-tool-warn)" />
          {t("tool.documentTruncated")}
        </div>
      )}
      {data.kind === "table"
        ? <TablePreview t={t} data={data} compact={compact} />
        : <TextPreview t={t} data={data} name={name || t("tool.documentPreview")} />}
    </div>
  );
}

export function DocumentPreview(props: PreviewProps): React.JSX.Element {
  const { previewRef, t } = props;
  if (
    !previewRef || !isDocumentPreview(previewRef) || !/^sha256:[0-9a-f]{64}$/.test(previewRef.key) ||
    !Number.isSafeInteger(previewRef.byteLength) || previewRef.byteLength <= 0
  ) {
    return <Status error text={t("tool.documentUnavailable")} />;
  }
  return <PreviewSnapshot key={previewRef.key} {...props} />;
}
