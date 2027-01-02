// attachment-node：FS CAS、魔数/文本嗅探、图像规范化、PDF 抽取与导入管线。
export { FsContentStore, type ContentIndexEntry } from "./cas-store";
export { sniffMedia, decodeText, type SniffKind, type SniffResult } from "./sniff";
export { parseDocumentPreview, isDocumentExtension } from "./documents";
export { probeFileImage, type FileImageProbe } from "./read-image";
export { readDocumentBytes, storeDocumentPreview, type StorePreview } from "./preview-storage";
export { normalizeImage, estimateImageTokens, type NormalizedImage } from "./images";
export { extractPdfText, extractPdfPreview, renderPdfPages, type PdfTextExtract } from "./pdf";
export { importAttachment, AttachmentImportError, PARSERS } from "./import";
