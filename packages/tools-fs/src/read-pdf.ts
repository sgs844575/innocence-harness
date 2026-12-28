import type { ReadFileSignature } from "./read-state";

/** PDF 读取的 Read 结果装配：探测/分页共用（中文注记口径同 Read 既有注记）。 */
export function renderPdfResult(
  outcome: { pageCount: number; pageNumber?: number; text?: string },
  signature: ReadFileSignature,
): { content: string } {
  const { pageCount, pageNumber, text } = outcome;
  if (pageNumber === undefined) {
    return {
      content:
        `[PDF 文档：共 ${pageCount} 页（${formatBytes(signature.size)}）。` +
        "按页读取文本：加 page 参数（1 起，一次一页）；本响应只含元数据]",
    };
  }
  const body = text && text.length > 0 ? text : "（本页无可抽取文本——扫描图/纯图形页）";
  return {
    content:
      `[PDF 第 ${pageNumber}/${pageCount} 页的抽取文本（非行结构，无行号；` +
      `引用请用 文件路径:page ${pageNumber} 格式）]\n${body}`,
  };
}

function formatBytes(size: number): string {
  return size >= 1024 * 1024 ? `${(size / (1024 * 1024)).toFixed(1)}MB` : `${Math.max(1, Math.round(size / 1024))}KB`;
}
