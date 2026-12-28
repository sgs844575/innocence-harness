/** 只包含静态文字和单元格值，不保留文档中的脚本、样式和外部链接。 */
export type DocumentPreview =
  | { kind: "document" | "pdf" | "slides"; sections: { number: number; text: string }[]; truncated: boolean }
  | { kind: "table"; sheets: { name: string; rows: string[][] }[]; truncated: boolean };

export { DOCUMENT_PREVIEW_TYPE } from "@innocenceharness/harness-session";
