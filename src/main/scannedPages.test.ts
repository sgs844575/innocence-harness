import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCanvas, loadImage, PDFDocument } from "@napi-rs/canvas";
import { afterEach, beforeEach, expect, it } from "vitest";
import { estimateImageTokens } from "@innocenceharness/attachment-node";
import { MAX_ATTACHMENT_BYTES, MAX_IMAGE_EDGE } from "@innocenceharness/attachment-runtime";
import { DEFAULT_SETTINGS, type ProviderProfile } from "@innocenceharness/harness-electron";
import { estimateInputTokens } from "@innocenceharness/harness-session";
import { toSdkMessages } from "@innocenceharness/harness-ai-runtime";
import { initAppDataRoot } from "./appDataRoot";
import { attachmentModel } from "./attachmentModel";
import {
  attachmentInputIssue, attachmentStore, createAttachmentResolver, getScannedPageCount,
  importAttachmentFromBytes, renderScannedPage, validateAttachmentsForSend,
} from "./attachments";
import { createScannedPages } from "./scannedPages";

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "scan-pages-"));
  initAppDataRoot(root);
});
afterEach(async () => { await fs.rm(root, { force: true, recursive: true }); });

async function makePdf(colors: string[], text?: string, large = false) {
  const pdf = new PDFDocument();
  for (const [i, color] of colors.entries()) {
    const ctx = pdf.beginPage(large ? 2400 : 180, large ? 1200 : 100);
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 2400, 1200);
    if (!i && text) ctx.fillText(text, 10, 40);
    pdf.endPage();
  }
  return (await importAttachmentFromBytes("same.pdf", pdf.close())).part;
}

it("离线选第 2、4 页，冷启动重新核实后只有这两张完整页图进入模型消息", async () => {
  const part = await makePdf(["red", "blue", "green", "black"]);
  expect(part.representations).toEqual([]);
  expect(await getScannedPageCount(part.source)).toBe(4);
  const [second, fourth] = await Promise.all([2, 4].map((n) => renderScannedPage(part.source, n)));
  part.representations = [second, fourth];
  const tokens = estimateImageTokens(360, 200);
  for (const item of part.representations) {
    expect(item).toMatchObject({ kind: "image", content: { mediaType: "image/png", estimatedTokens: tokens } });
  }
  const message = { role: "user" as const, parts: [part] };
  expect(estimateInputTokens([message])).toBe(2 * tokens);
  await validateAttachmentsForSend([part], true);
  const restarted = createScannedPages(attachmentStore);
  await restarted.verify(structuredClone(part));
  const rows = await toSdkMessages([message], createAttachmentResolver(() => true), true);
  expect(rows).toHaveLength(1);
  const pieces = rows[0]!.content as { type: string; image: string }[];
  expect(pieces.map((item) => item.type)).toEqual(["image", "image"]);
  const samples = [];
  for (const piece of pieces) {
    const image = await loadImage(Buffer.from(piece.image, "base64"));
    const ctx = createCanvas(1, 1).getContext("2d");
    ctx.drawImage(image, 0, 0, 1, 1);
    samples.push([...ctx.getImageData(0, 0, 1, 1).data]);
  }
  expect(samples).toEqual([[0, 0, 255, 255], [0, 0, 0, 255]]);
  expect(attachmentInputIssue([part], true, "", { maxInput: 2 * tokens })).toBeUndefined();
  expect(attachmentInputIssue([part], true, "", { maxInput: 2 * tokens - 1 })).toBe("model-input-limit");
  expect(attachmentInputIssue([part], true, "added text", { contextWindow: 2 * tokens })).toBe("model-input-limit");
}, 20_000);

it("文字与混合文档只保留抽取文字，禁止通过页图入口发送", async () => {
  for (const colors of [["white"], ["white", "blue"]]) {
    const part = await makePdf(colors, "Text first");
    expect(part.representations.map((item) => item.kind)).toEqual(["text"]);
    await expect(getScannedPageCount(part.source)).rejects.toThrow("source-missing");
    await expect(renderScannedPage(part.source, 1)).rejects.toThrow("source-missing");
    await validateAttachmentsForSend([part], false);
    expect(await createAttachmentResolver(() => false)(part)).toMatchObject([
      { type: "text", text: expect.stringContaining("Text first") },
    ]);
  }
}, 20_000);

it("拒绝空选、重复、乱序、伪造页码、同名文件串用及错误的图像估值", async () => {
  const part = await makePdf(["red", "blue"]);
  const twin = await makePdf(["black", "green"]);
  const first = await renderScannedPage(part.source, 1);
  const second = await renderScannedPage(part.source, 2);
  const wrong = await renderScannedPage(twin.source, 1);
  for (const representations of [[], [second, first], [first, first], [first, { ...first, page: 2 }],
    [wrong], [{ ...first, page: undefined }], [{ ...first, content: { ...first.content, estimatedTokens: 1 } }]]) {
    await expect(validateAttachmentsForSend([{ ...part, representations }], true)).rejects.toThrow();
  }
  for (const page of [0, -1, 1.5, NaN, 3, 201]) {
    await expect(renderScannedPage(part.source, page)).rejects.toThrow("page-invalid");
  }
  for (const vision of [false, undefined]) {
    await expect(validateAttachmentsForSend([{ ...part, representations: [first] }], vision)).rejects.toThrow();
  }
  expect(await renderScannedPage(part.source, 1)).toEqual(first);
}, 20_000);

it("最长边与原始大小受限，清理或等长篡改后不能用缓存冒充原件", async () => {
  const part = await makePdf(["green"], undefined, true);
  const page = await renderScannedPage(part.source, 1);
  part.representations = [page];
  const image = await loadImage(Buffer.from(await attachmentStore().get(page.content.key)));
  expect([image.width, image.height]).toEqual([MAX_IMAGE_EDGE, MAX_IMAGE_EDGE / 2]);
  await expect(getScannedPageCount({ ...part.source, byteLength: MAX_ATTACHMENT_BYTES + 1 })).rejects.toThrow("source-missing");
  await fs.writeFile(attachmentStore().objectPath(page.content.key), Buffer.alloc(page.content.byteLength));
  await expect(validateAttachmentsForSend([part], true)).rejects.toThrow();
  await expect(createAttachmentResolver(() => true)(part)).rejects.toThrow();
  await attachmentStore().delete(page.content.key);
  await expect(validateAttachmentsForSend([part], true)).rejects.toThrow();
  await fs.writeFile(attachmentStore().objectPath(part.source.key), Buffer.alloc(part.source.byteLength));
  await expect(getScannedPageCount(part.source)).rejects.toThrow("source-missing");
  await expect(renderScannedPage(part.source, 1)).rejects.toThrow("source-missing");
}, 20_000);

it("能力与上限只取实际服务中的唯一模型，文档能力或同名模型不能代替", () => {
  const first: ProviderProfile = {
    id: "one", name: "Configured", kind: "openai", enabled: true, apiKey: "fixture", baseURL: "",
    models: [{ id: "shared", source: "manual", inputModalities: ["text", "image"], maxInput: 5000 }],
  };
  const second: ProviderProfile = { ...first, id: "two",
    models: [{ id: "shared", source: "manual", inputModalities: ["text", "document"], maxInput: 1500 }] };
  const settings = { ...structuredClone(DEFAULT_SETTINGS), activeModel: "shared", profiles: [first, second] };
  expect(attachmentModel({ ...settings, activeProfileId: "one" })).toMatchObject({ inputImage: true, maxInput: 5000 });
  expect(attachmentModel({ ...settings, activeProfileId: "two" })).toMatchObject({ inputImage: false, maxInput: 1500 });
  first.enabled = false;
  expect(attachmentModel({ ...settings, activeProfileId: "one" }).inputImage).not.toBe(true);
  expect(attachmentModel({ ...settings, activeProfileId: "missing" }).inputImage).not.toBe(true);
});
