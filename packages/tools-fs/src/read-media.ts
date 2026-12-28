import fs from "node:fs/promises";
import path from "node:path";
import {
  decodeText, estimateImageTokens, isDocumentExtension, normalizeImage, probeFileImage, readDocumentBytes, type FileImageProbe,
} from "@innocenceharness/attachment-node";
import { MAX_ATTACHMENT_BYTES } from "@innocenceharness/attachment-runtime";
import type { ToolResult } from "@innocenceharness/harness-tools";
import type { FsPluginConfig } from "./config";

type ReadInput =
  | Exclude<FileImageProbe, { kind: "other" | "pdf" }>
  | { kind: "document"; extension: string; bytes: Uint8Array }
  | { kind: "text"; text: string };

export async function readInput(target: string, size: number, signal: AbortSignal): Promise<ReadInput> {
  signal.throwIfAborted();
  const file = await fs.open(target, "r");
  try {
    const input = await probeFileImage(file, size);
    if (input.kind === "error" || input.kind === "image") return input;
    const extension = input.kind === "pdf" ? ".pdf" : path.extname(target).toLowerCase();
    if (input.kind === "pdf" || isDocumentExtension(extension)) {
      if (size > MAX_ATTACHMENT_BYTES) {
        return { kind: "error", reason: `Document exceeds the ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MiB limit. Read a smaller extract.` };
      }
      return { kind: "document", extension, bytes: await readDocumentBytes(file, size) };
    }
    const text = decodeText(await file.readFile({ signal }));
    return text === null
      ? { kind: "error", reason: "Unsupported binary file. Read accepts text, images, PDF, documents, presentations and spreadsheets." }
      : { kind: "text", text };
  } finally {
    await file.close();
  }
}

/** 模型与预览共用同一份规范化图像。无存储端口时沿用工具的内联图像协议。 */
export async function renderImageResult(
  input: Extract<ReadInput, { kind: "image" }>,
  storePreview: FsPluginConfig["storePreview"],
): Promise<ToolResult> {
  const animated = input.mediaType === "image/gif";
  const image = await normalizeImage(input.bytes, { animated }).catch(() => null);
  if (!image) return { isError: true, content: "Could not decode the image. Check that the file is intact." };

  const bytes = image.bytes ?? input.bytes;
  const mediaType = image.bytes ? "image/png" : input.mediaType;
  const content = `Read ${mediaType} at ${image.width}x${image.height} pixels${animated ? " (GIF first frame)" : ""}.`;
  if (!storePreview) {
    return { content, images: [{ mediaType, data: Buffer.from(bytes).toString("base64") }] };
  }
  try {
    const { key, byteLength } = await storePreview(bytes, mediaType);
    const estimatedTokens = estimateImageTokens(image.width, image.height);
    return { content, previewRef: { key, byteLength, mediaType, estimatedTokens } };
  } catch {
    return { isError: true, content: "Could not store the image. Check available storage and retry." };
  }
}
