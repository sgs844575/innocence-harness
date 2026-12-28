import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCanvas } from "@napi-rs/canvas";
import { DOCUMENT_PREVIEW_TYPE, MAX_ATTACHMENT_BYTES } from "@innocenceharness/attachment-runtime";
import { readDocumentPreview } from "./documentPreview";
import { initAppDataRoot } from "./appDataRoot";
import { attachmentStore } from "./attachments";
import { listWorkspaceDir, listWorkspaceFiles, MAX_WORKSPACE_READ_BYTES, readWorkspaceFile } from "./workspaceFiles";

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(path.join(os.tmpdir(), "wsfiles-"));
  initAppDataRoot(temp);
});
afterAll(() => rm(temp, { recursive: true, force: true }));

async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(temp, "workspace-"));
  await mkdir(path.join(root, "src", "deep"), { recursive: true });
  await mkdir(path.join(root, "node_modules", "pkg"), { recursive: true });
  await mkdir(path.join(root, ".git"), { recursive: true });
  await writeFile(path.join(root, "b.ts"), "b", "utf8");
  await writeFile(path.join(root, "a.ts"), "a", "utf8");
  await writeFile(path.join(root, "src", "c.ts"), "c", "utf8");
  await writeFile(path.join(root, "src", "deep", "d.ts"), "d", "utf8");
  await writeFile(path.join(root, "node_modules", "pkg", "x.js"), "x", "utf8");
  await writeFile(path.join(root, ".git", "HEAD"), "ref", "utf8");
  await writeFile(path.join(root, "bin.dat"), Buffer.from([0x00, 0x01]));
  return root;
}

describe("listWorkspaceDir", () => {
  it("目录在前、按名排序，rel 逐级拼接", async () => {
    const root = await fixture();
    const top = await listWorkspaceDir(root, "");
    expect(top.map((entry) => entry.name)).toEqual([".git", "node_modules", "src", "a.ts", "b.ts", "bin.dat"]);
    expect(top[2]).toEqual({ name: "src", rel: "src", isDir: true });
    const inner = await listWorkspaceDir(root, "src");
    expect(inner.map((entry) => entry.rel)).toEqual(["src/deep", "src/c.ts"]);
  });

  it("拒绝越界相对路径", async () => {
    const root = await fixture();
    await expect(listWorkspaceDir(root, "../outside")).rejects.toThrow(/outside workspace/);
  });
});

describe("readWorkspaceFile", () => {
  it("分隔表按内容存储，预览入口拒绝原始附件、非法键和损坏的数据", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "names.csv"), '编号,名称\n001,"a,b"', "utf8");
    const result = await readWorkspaceFile(root, "names.csv");
    expect(result.previewRef?.mediaType).toEqual(DOCUMENT_PREVIEW_TYPE);
    expect(await readDocumentPreview(result.previewRef?.key)).toMatchObject({
      kind: "table", sheets: [{ rows: [["编号", "名称"], ["001", "a,b"]] }],
    });
    await writeFile(path.join(root, "locked.docx"), "not a document", "utf8");
    expect((await readWorkspaceFile(root, "locked.docx")).previewRef).toBeNull();
    expect(await readDocumentPreview("../file")).toBeNull();
    const raw = await attachmentStore().put(Buffer.from('{"kind":"pdf","truncated":false,"sections":[]}'), "text/plain");
    const invalid = await attachmentStore().put(Buffer.from('{"kind":"pdf","truncated":false,"sections":[null]}'), DOCUMENT_PREVIEW_TYPE);
    expect(await readDocumentPreview(raw.key)).toBeNull();
    expect(await readDocumentPreview(invalid.key)).toBeNull();
    expect(await readDocumentPreview(`sha256:${"0".repeat(64)}`)).toBeNull();
  });

  it("按内容识别图片，保留未截断的原件并只返回快照引用", async () => {
    const root = await fixture();
    const bytes = createCanvas(10, 20).toBuffer("image/png");
    await writeFile(path.join(root, "image.txt"), bytes);
    const result = await readWorkspaceFile(root, "image.txt");
    expect(result).toEqual({
      content: "", truncated: false, binary: true,
      previewRef: { key: expect.stringMatching(/^sha256:/), mediaType: "image/png", byteLength: bytes.length },
    });
    await writeFile(path.join(root, "image.txt"), "changed");
    expect(await attachmentStore().get(result.previewRef!.key)).toEqual(new Uint8Array(bytes));
    expect(await readWorkspaceFile(root, "image.txt")).toEqual({ content: "changed", truncated: false, binary: false });
  });

  it("超限图片不返回截断的图片或文本，伪装成图片的文本仍按文本上限读取", async () => {
    const root = await fixture();
    const file = path.join(root, "big.png");
    await writeFile(file, createCanvas(1, 1).toBuffer("image/png"));
    await truncate(file, MAX_ATTACHMENT_BYTES + 1);
    expect(await readWorkspaceFile(root, "big.png")).toEqual({
      content: "", truncated: false, binary: true, previewRef: null,
    });
    await writeFile(file, "a".repeat(MAX_WORKSPACE_READ_BYTES + 1));
    const result = await readWorkspaceFile(root, "big.png");
    expect(result.truncated).toBe(true);
    expect(result.content).toHaveLength(MAX_WORKSPACE_READ_BYTES);
    expect(result.previewRef).toBeUndefined();
  });

  it("读取文本内容；NUL 嗅探判定二进制不回内容", async () => {
    const root = await fixture();
    await expect(readWorkspaceFile(root, "a.ts")).resolves.toEqual({ content: "a", truncated: false, binary: false });
    await expect(readWorkspaceFile(root, "bin.dat")).resolves.toEqual({ content: "", truncated: false, binary: true });
    await expect(readWorkspaceFile(root, "../../etc/passwd")).rejects.toThrow(/outside workspace/);
  });
});

describe("listWorkspaceFiles", () => {
  it("跳过 .git/node_modules 并返回排序清单", async () => {
    const root = await fixture();
    await expect(listWorkspaceFiles(root)).resolves.toEqual(["a.ts", "b.ts", "bin.dat", "src/c.ts", "src/deep/d.ts"]);
  });
});
