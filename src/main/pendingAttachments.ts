import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { FsContentStore } from "@innocenceharness/attachment-node";
import { MAX_ATTACHMENT_BYTES } from "@innocenceharness/attachment-runtime";
import { checkedFilePath, openSecureStorage } from "@innocenceharness/secure-storage-node";
import type { AttachmentPart } from "../shared/ipc";

const failure = () => new Error("Attachment content unavailable");

async function checked(root: string, name: string) {
  const file = await checkedFilePath(root, "content/" + name);
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4 * MAX_ATTACHMENT_BYTES) throw failure();
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw failure();
    return null;
  }
}

function relative(key: string) {
  if (!/^sha256:[0-9a-f]{64}$/.test(key)) throw failure();
  return "sha256/" + key.slice(7, 9) + "/" + key.slice(9);
}

export async function readVerifiedAttachment(root: string, store: FsContentStore, key: string, size?: number) {
  const stat = await checked(root, relative(key));
  if (!stat || (size !== undefined && stat.size !== size)) throw failure();
  const bytes = await store.get(key);
  if (bytes.byteLength !== stat.size || "sha256:" + createHash("sha256").update(bytes).digest("hex") !== key) throw failure();
  return bytes;
}

/** 原件和模型可见的派生内容均按接收时的长度、摘要核实。 */
export async function checkPendingAttachments(root: string, parts: readonly AttachmentPart[]) {
  const store = new FsContentStore(path.join(root, "content"));
  const seen = new Map<string, number>();
  for (const part of parts) {
    for (const ref of [part.source, ...part.representations.map(({ content }) => content)]) {
      if (seen.get(ref.key) === ref.byteLength) continue;
      await readVerifiedAttachment(root, store, ref.key, ref.byteLength);
      seen.set(ref.key, ref.byteLength);
    }
  }
}

// 索引可能因上次中断而缺项。只识别标准对象路径，临时写入和清理标记不随根迁移。
async function* objects(root: string) {
  const base = path.join(root, "content", "sha256");
  await checkedFilePath(root, "content/sha256/.check");
  const dirs = await fs.readdir(base, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const dir of dirs) {
    if (!/^[a-f0-9]{2}$/.test(dir.name)) continue;
    if (!dir.isDirectory()) throw failure();
    for (const entry of await fs.readdir(path.join(base, dir.name), { withFileTypes: true })) {
      if (!/^[a-f0-9]{62}$/.test(entry.name)) continue;
      if (!entry.isFile()) throw failure();
      yield "sha256:" + dir.name + entry.name;
    }
  }
}

/** 保留目标独有的对象和索引项。相同键仅在实际字节也一致时复用。 */
export async function copyAttachmentContent(
  source: string, target: string, publishIndex?: (text: string) => Promise<void>,
) {
  try {
    await fs.mkdir(target, { recursive: true });
    await checked(source, "index.json");
    await checked(target, "index.json");
    await checked(target, "index.json.tmp");
    await checkedFilePath(target, "content/temp/.check");
    const src = new FsContentStore(path.join(source, "content"));
    const dest = new FsContentStore(path.join(target, "content"));
    const meta = await src.entries();
    const index = await dest.entries();
    let storage;
    for await (const key of objects(source)) {
      const content = await readVerifiedAttachment(source, src, key);
      const name = relative(key);
      const exists = await checked(target, name);
      storage ??= await openSecureStorage(path.join(target, "content"), { dirs: ["temp"] });
      if (!exists) await storage.createFileExclusive(name, content);
      await readVerifiedAttachment(target, dest, key, content.byteLength);
      const entry = meta.get(key) ?? index.get(key);
      index.set(key, {
        mediaType: entry?.mediaType || "application/octet-stream",
        byteLength: content.byteLength,
        at: entry && Number.isFinite(entry.at) ? entry.at : Date.now(),
      });
    }
    if (storage) {
      const text = JSON.stringify(Object.fromEntries(index));
      if (publishIndex) await publishIndex(text);
      else await storage.writeFileAtomic("index.json", text);
    }
  } catch {
    throw failure();
  }
}
