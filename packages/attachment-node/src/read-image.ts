import type { FileHandle } from "node:fs/promises";
import { MAX_ATTACHMENT_BYTES } from "@innocenceharness/attachment-runtime";
import { sniffMedia } from "./sniff";

export type FileImageProbe =
  | { kind: "pdf" }
  | { kind: "other" }
  | { kind: "image"; mediaType: string; bytes: Buffer }
  | { kind: "error"; reason: string };

/** 短读时续读，始终显式指定位置，保留调用方的文件游标。 */
export async function readPrefix(file: FileHandle, limit: number): Promise<Buffer> {
  const bytes = Buffer.alloc(limit);
  let offset = 0;
  while (offset < limit) {
    const { bytesRead } = await file.read(bytes, offset, limit - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return bytes.subarray(0, offset);
}

/** 只对图片读取完整内容。首 1 KiB 可能截断多字节字符，其他文件由调用方判断文本编码。 */
export async function probeFileImage(file: FileHandle, byteLength?: number): Promise<FileImageProbe> {
  const head = await readPrefix(file, 1024);
  const media = sniffMedia(head);
  if (media.kind === "pdf") return { kind: "pdf" };
  if (media.kind !== "image") return { kind: "other" };

  const size = byteLength ?? (await file.stat()).size;
  if (size > MAX_ATTACHMENT_BYTES) {
    const limit = MAX_ATTACHMENT_BYTES / 1024 / 1024;
    return { kind: "error", reason: `Image exceeds the ${limit} MiB limit. Resize it before reading.` };
  }
  // 多读一个字节以识别探测后增长的文件，避免传递被截断的图片。
  const bytes = await readPrefix(file, size + 1);
  if (bytes.length !== size || !bytes.subarray(0, head.length).equals(head)) {
    return { kind: "error", reason: "The image changed during reading. Read it again." };
  }
  return { kind: "image", mediaType: media.mediaType, bytes };
}
