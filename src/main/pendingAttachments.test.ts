import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { FsContentStore } from "@innocenceharness/attachment-node";
import { initAppDataRoot } from "./appDataRoot";
import { attachmentStore, importAttachmentFromBytes, sweepAttachments } from "./attachments";
import { checkPendingAttachments, copyAttachmentContent } from "./pendingAttachments";

let dir: string;
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "pending-attachments-"));
  initAppDataRoot(dir);
});
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });

it("只在排队消息中出现的附件也受清理保护，无法核实可达集时跳过整轮回收", async () => {
  const store = attachmentStore();
  const keep = await store.put(Buffer.from("saved"));
  const orphan = await store.put(Buffer.from("old"));
  const log = vi.fn();
  await fs.writeFile(path.join(dir, "content", "gc.json"), JSON.stringify({ [keep.key]: 1, [orphan.key]: 1 }));
  await sweepAttachments([], log, async () => { throw new Error("private data"); });
  expect(await store.has(orphan.key)).toBe(true);
  expect(JSON.stringify(log.mock.calls)).not.toContain("private data");
  await sweepAttachments([], log, async () => new Set([keep.key]));
  expect(await store.has(keep.key)).toBe(true);
  expect(await store.has(orphan.key)).toBe(false);
});

it("迁移后能读取附件，保留同一目标中的独有对象，重复迁移幂等", async () => {
  const target = path.join(dir, "other");
  const other = new FsContentStore(path.join(target, "content"));
  const existing = await other.put(Buffer.from("existing"));
  const { part } = await importAttachmentFromBytes("notes.md", Buffer.from("# test"));
  await checkPendingAttachments(dir, [part]);
  await copyAttachmentContent(dir, target);
  await copyAttachmentContent(dir, target);
  await checkPendingAttachments(target, [part]);
  expect(await other.has(existing.key)).toBe(true);
  expect(await new FsContentStore(path.join(target, "content")).entries()).toEqual(
    expect.objectContaining({ size: (await attachmentStore().entries()).size + 1 }));
});

it("即使索引损坏也不丢失对象，目标索引临时路径被链接时不写入", async () => {
  const source = path.join(dir, "unindexed");
  const target = path.join(dir, "new");
  const record = await new FsContentStore(path.join(source, "content")).put(Buffer.from("unindexed"));
  await fs.writeFile(path.join(source, "content/index.json"), "bad");
  await fs.mkdir(path.join(target, "content"), { recursive: true });
  const other = path.join(dir, "private");
  await fs.writeFile(other, "untouched");
  const alias = path.join(target, "content/index.json.tmp");
  await fs.link(other, alias);
  await expect(copyAttachmentContent(source, target)).rejects.toThrow();
  expect(await fs.readFile(other, "utf8")).toBe("untouched");
  await fs.unlink(alias);
  await copyAttachmentContent(source, target);
  expect(await new FsContentStore(path.join(target, "content")).has(record.key)).toBe(true);
});

it("文件长度相同但内容被替换，或对象是硬链接时，禁止发送和迁移", async () => {
  const { part } = await importAttachmentFromBytes("bad.txt", Buffer.from("private"));
  const file = attachmentStore().objectPath(part.source.key);
  const link = path.join(dir, "alias");
  await fs.link(file, link);
  await expect(checkPendingAttachments(dir, [part])).rejects.toThrow();
  await expect(copyAttachmentContent(dir, path.join(dir, "invalid"))).rejects.toThrow();
  await fs.unlink(link);
  await fs.writeFile(file, "changed");
  await expect(checkPendingAttachments(dir, [part])).rejects.toThrow();
  await expect(copyAttachmentContent(dir, path.join(dir, "invalid"))).rejects.toThrow();
});
