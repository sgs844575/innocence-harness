export const documentZhCN = {
  "tool.documentPreview": "文档预览",
  "tool.documentSheets": "工作表",
  "tool.documentSheet": "工作表 {n}",
  "tool.documentPage": "第 {n} 页",
  "tool.documentSlide": "幻灯片 {n}",
  "tool.documentTruncated": "内容已截断，仅显示部分内容。",
  "tool.documentEmpty": "文件中没有可预览的内容",
  "tool.documentScan": "没有可提取的文字，文件可能是扫描件。",
  "tool.documentUnavailable": "无法读取文件，文件可能已损坏或受密码保护。",
  "tool.fileUnsupported": "暂不支持此文件格式",
} as const;

export const documentEnUS = {
  "tool.documentPreview": "Document preview",
  "tool.documentSheets": "Sheets",
  "tool.documentSheet": "Sheet {n}",
  "tool.documentPage": "Page {n}",
  "tool.documentSlide": "Slide {n}",
  "tool.documentTruncated": "Content truncated. Only part of the file is shown.",
  "tool.documentEmpty": "No content to preview",
  "tool.documentScan": "No text could be extracted. This may be a scan.",
  "tool.documentUnavailable": "Unable to read this file. It may be damaged or password-protected.",
  "tool.fileUnsupported": "Unsupported file format",
} satisfies Record<keyof typeof documentZhCN, string>;
