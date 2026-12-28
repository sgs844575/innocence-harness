import { buffer } from "node:stream/consumers";
import type { Entry, ZipFile } from "yauzl";

const MAX_ENTRIES = 4096;
const MAX_EXPANDED = 64 * 1024 * 1024;
const MAX_XML = 16 * 1024 * 1024;

/** 只在内存中打开预览需要的部件。先检查目录，避免提前展开图片、对象或脚本。 */
export async function documentParts(bytes: Buffer, selected: RegExp): Promise<Map<string, Buffer>> {
  const { fromBuffer } = await import("yauzl");
  const zip = await new Promise<ZipFile>((resolve, reject) =>
    fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true }, (err, file) => err ? reject(err) : resolve(file)),
  );
  try {
    const entries: Entry[] = [];
    let total = 0;
    if (zip.entryCount > MAX_ENTRIES) throw new Error("Too many document parts.");
    await new Promise<void>((resolve, reject) => {
      zip.once("error", reject);
      zip.once("end", resolve);
      zip.on("entry", (entry: Entry) => {
        total += entry.uncompressedSize;
        if (entry.isEncrypted() || total > MAX_EXPANDED) {
          reject(new Error("Encrypted or oversized document."));
          return;
        }
        if (selected.test(entry.fileName)) entries.push(entry);
        zip.readEntry();
      });
      zip.readEntry();
    });

    const parts = new Map<string, Buffer>();
    for (const entry of entries) {
      if (entry.uncompressedSize > MAX_XML || parts.has(entry.fileName)) throw new Error("Invalid document part.");
      const stream = await new Promise<import("node:stream").Readable>((resolve, reject) =>
        zip.openReadStream(entry, (err, input) => err ? reject(err) : resolve(input)),
      );
      const content = await buffer(stream);
      if (content.includes("<!DOCTYPE")) throw new Error("Document type declarations are unsupported.");
      parts.set(entry.fileName, content);
    }
    return parts;
  } finally {
    zip.close();
  }
}
