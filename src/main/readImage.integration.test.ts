import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createCanvas } from "@napi-rs/canvas";
import { CFB, utils, write } from "@e965/xlsx";
import { convertArrayToReadableStream, MockLanguageModelV3 } from "ai/test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { DOCUMENT_PREVIEW_TYPE } from "@innocenceharness/attachment-runtime";
import { DEFAULT_SETTINGS, HarnessRuntime, decodeTranscript, staticSpineSuite } from "@innocenceharness/harness-electron";
import { createFsPlugin } from "@innocenceharness/tools-fs";
import { IPC } from "../shared/ipc";
import { initAppDataRoot } from "./appDataRoot";
import { attachmentStore, createAttachmentResolver } from "./attachments";
import { readDocumentPreview } from "./documentPreview";
import { createRuntimeHooks } from "./runtimeHooks";
import { readWorkspaceFile } from "./workspaceFiles";

const send = vi.hoisted(() => vi.fn());
vi.mock("./appWindow", () => ({ getMainWindow: () => ({ isDestroyed: () => false, webContents: { send } }) }));
vi.mock("./logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

let root: string;
const png = createCanvas(3, 2).toBuffer("image/png");
beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "read-image-"));
  initAppDataRoot(root);
  await writeFile(path.join(root, "sample.png"), png);
});
afterAll(() => rm(root, { recursive: true, force: true }));

function step(reason: "tool-calls" | "stop", ...parts: LanguageModelV3StreamPart[]) {
  return {
    stream: convertArrayToReadableStream<LanguageModelV3StreamPart>([
      { type: "stream-start", warnings: [] },
      ...parts,
      {
        type: "finish",
        usage: {
          inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 1, text: 1, reasoning: 0 },
        },
        finishReason: { unified: reason, raw: reason },
      },
    ]),
  };
}

async function readWithModel(sessionId: string, file: string, vision: boolean) {
  send.mockClear();
  let turn = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => turn++ === 0
      ? step("tool-calls", { type: "tool-call", toolName: "Read", toolCallId: "read", input: JSON.stringify({ path: file }) })
      : step("stop", { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "Done." }, { type: "text-end", id: "t" }),
  });
  const runtime = new HarnessRuntime({
    settings: () => ({ ...DEFAULT_SETTINGS, workspaceRoot: root, permissionMode: "auto" }),
    sessionSpine: staticSpineSuite,
    persistDir: root,
    hooks: createRuntimeHooks(new Map()),
    pluginsForSession: () => [createFsPlugin({ storePreview: (bytes, type) => attachmentStore().put(bytes, type) })],
    resolveAttachment: createAttachmentResolver(() => vision),
    providerFactory: () => ({
      id: "test",
      model: { providerId: "test", modelId: sessionId, value: model },
      async *chat() { throw new Error("Unexpected legacy provider call"); },
    }),
  });
  try {
    await runtime.send({ sessionId, messageId: "answer", taskId: "", routeId: "main", text: `Inspect ${file}.` });
    const transcript = await readFile(path.join(root, `${sessionId}.jsonl`), "utf8");
    const result = decodeTranscript(transcript).history.flatMap((m) => m.parts).find((p) => p.type === "toolResult");
    if (!result?.previewRef) throw new Error(`Missing preview for ${file}: ${result?.content}`);
    expect(send).toHaveBeenCalledWith(IPC.chatTool, expect.objectContaining({
      part: expect.objectContaining({ type: "toolResult", toolCallId: "read", isError: false, previewRef: result.previewRef }),
    }));
    expect(model.doStreamCalls).toHaveLength(2);
    const prompt = model.doStreamCalls[1]!.prompt;
    const images = prompt.flatMap((m) => m.role === "user" ? m.content.filter((p) => p.type === "file") : []);
    return { prompt, images, transcript, previewRef: result.previewRef };
  } finally {
    await runtime.disposeAll();
  }
}

it.each([true, false])("Read keeps a snapshot in live events and history and gates model images (vision=%s)", async (vision) => {
  const { prompt, images, transcript, previewRef } = await readWithModel(vision ? "vision" : "plain", "sample.png", vision);
  expect(previewRef).toMatchObject({ mediaType: "image/png", byteLength: png.length });
  expect(await attachmentStore().get(previewRef.key)).toEqual(new Uint8Array(png));
  expect(transcript).not.toContain(png.toString("base64"));
  expect(JSON.stringify(send.mock.calls)).not.toContain(png.toString("base64"));
  if (vision) {
    expect(images).toEqual([expect.objectContaining({ mediaType: "image/png", data: png.toString("base64") })]);
  } else {
    expect(images).toEqual([]);
    expect(JSON.stringify(prompt)).toContain("withheld");
  }
});

function docx(text: string): Buffer {
  const archive = CFB.utils.cfb_new();
  CFB.utils.cfb_add(archive, "word/document.xml", Buffer.from(
    `<w:document xmlns:w="urn:document"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  ));
  return CFB.write(archive, { type: "buffer", fileType: "zip", compression: true });
}

function xlsx(text: string): Buffer {
  const book = utils.book_new();
  utils.book_append_sheet(book, utils.aoa_to_sheet([[text, 36]]), "进度");
  return write(book, { type: "buffer", bookType: "xlsx" });
}

it.each([
  {
    ext: "docx", build: docx, body: "1\t初稿",
    preview: (text: string) => ({ kind: "document", sections: [{ number: 1, text }], truncated: false }),
  },
  {
    ext: "xlsx", build: xlsx, body: "1\t[Sheet 进度]\n2\t1\t初稿\t36",
    preview: (text: string) => ({ kind: "table", sheets: [{ name: "进度", rows: [[text, "36"]] }], truncated: false }),
  },
])("Read sends extracted $ext text and keeps an immutable preview", async ({ ext, build, body, preview }) => {
  const file = `sample.${ext}`;
  const absolute = path.join(root, file);
  const bytes = build("初稿");
  await writeFile(absolute, bytes);
  const { prompt, images, transcript, previewRef } = await readWithModel(ext, file, true);
  expect(prompt.at(-1)).toMatchObject({
    role: "tool", content: [{ toolCallId: "read", output: { type: "text", value: expect.stringContaining(body) } }],
  });
  expect(images).toEqual([]);
  expect(JSON.stringify(prompt)).not.toContain(previewRef.key);
  expect(transcript).not.toContain(bytes.toString("base64"));
  expect(previewRef.mediaType).toBe(DOCUMENT_PREVIEW_TYPE);
  expect(await readWorkspaceFile(root, file)).toMatchObject({ content: "", previewRef });

  await writeFile(absolute, build("修订稿"));
  const current = await readWorkspaceFile(root, file);
  expect(await readDocumentPreview(current.previewRef?.key)).toEqual(preview("修订稿"));
  expect(await readDocumentPreview(previewRef.key)).toEqual(preview("初稿"));
});
