import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { FsContentStore, estimateImageTokens } from "@innocenceharness/attachment-node";
import { MAX_ATTACHMENT_BYTES, MAX_IMAGE_EDGE } from "@innocenceharness/attachment-runtime";
import { ToolsPlugin, createExecutionScope, type ToolContext } from "@innocenceharness/harness-tools";
import { Context } from "@innocenceharness/kernel";
import { createFsPlugin, createReadFileRegistry, createReadTool } from "../src";

let root: string;
const read = createReadTool(createReadFileRegistry());
const ctx = (): ToolContext => ({
  workspaceRoot: root,
  signal: new AbortController().signal,
  log: () => {},
  scope: createExecutionScope("Read"),
});

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "innocence-read-image-"));
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("Read images", () => {
  const canvas = createCanvas(3, 2);
  it.each([
    ["image/png", canvas.toBuffer("image/png")],
    ["image/jpeg", canvas.toBuffer("image/jpeg")],
    ["image/webp", canvas.toBuffer("image/webp")],
  ] as const)(
    "returns a real %s image by signature even with a text extension",
    async (mediaType, bytes) => {
      const file = `${mediaType.slice(6)}.txt`;
      await fs.writeFile(path.join(root, file), bytes);
      const result = await read.execute({ path: file, offset: 10, limit: 1 }, ctx());
      expect(result.isError).toBeUndefined();
      expect(result.images).toEqual([{ mediaType, data: bytes.toString("base64") }]);
      expect(result.content).toContain("3x2");
      expect(result.content).not.toContain(bytes.toString("base64"));
      expect(result.content).not.toContain("\t");
    },
  );

  it("returns the first frame of a GIF as a static image", async () => {
    const gif = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");
    await fs.writeFile(path.join(root, "tiny.gif"), gif);
    const result = await read.execute({ path: "tiny.gif" }, ctx());
    expect(result.images?.[0]?.mediaType).toBe("image/png");
    expect(result.content).toMatch(/first frame/i);
    const image = await loadImage(Buffer.from(result.images![0]!.data, "base64"));
    expect([image.width, image.height]).toEqual([1, 1]);
  });

  it("stores the scaled image via the plugin and returns only a reference", async () => {
    const store = new FsContentStore(path.join(root, "content"));
    const kernel = new Context();
    await kernel.plugin(ToolsPlugin);
    await kernel.plugin(createFsPlugin({ storePreview: (bytes, type) => store.put(bytes, type) }));
    const bytes = createCanvas(MAX_IMAGE_EDGE * 2, 40).toBuffer("image/jpeg");
    await fs.writeFile(path.join(root, "wide.jpg"), bytes);
    const result = await kernel.tools.get("Read")!.execute({ path: "wide.jpg" }, ctx());
    expect(result.images).toBeUndefined();
    expect(result.previewRef).toBeDefined();
    const saved = await store.get(result.previewRef!.key);
    expect(result.previewRef).toEqual({
      key: expect.stringMatching(/^sha256:/),
      mediaType: "image/png",
      byteLength: saved.byteLength,
      estimatedTokens: estimateImageTokens(MAX_IMAGE_EDGE, 20),
    });
    const image = await loadImage(Buffer.from(saved));
    expect([image.width, image.height]).toEqual([MAX_IMAGE_EDGE, 20]);
    expect(result.content).toContain(`${MAX_IMAGE_EDGE}x20`);
  });

  it("reports a storage failure without leaking bytes or a broken reference", async () => {
    const tool = createReadTool(createReadFileRegistry(), {
      storePreview: async () => { throw new Error("full"); },
    });
    await fs.writeFile(path.join(root, "fail.png"), canvas.toBuffer("image/png"));
    const result = await tool.execute({ path: "fail.png" }, ctx());
    expect(result).toEqual({ isError: true, content: expect.stringMatching(/store/i) });
  });

  it("rejects oversized images before decoding them", async () => {
    const file = path.join(root, "large.png");
    await fs.writeFile(file, createCanvas(1, 1).toBuffer("image/png"));
    await fs.truncate(file, MAX_ATTACHMENT_BYTES + 1);
    const result = await read.execute({ path: "large.png" }, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/25 MiB/);
    expect(result.images).toBeUndefined();
  });

  it("prevents a workspace link from reading or storing an image outside the allowed root", async () => {
    const workspaceRoot = path.join(root, "workspace");
    const outside = path.join(root, "outside");
    await fs.mkdir(workspaceRoot);
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "private.png"), canvas.toBuffer("image/png"));
    await fs.symlink(outside, path.join(workspaceRoot, "link"), "junction");
    let stored = false;
    const tool = createReadTool(createReadFileRegistry(), {
      storePreview: async () => {
        stored = true;
        throw new Error("unexpected storage");
      },
    });
    await expect(tool.execute({ path: "link/private.png" }, { ...ctx(), workspaceRoot })).rejects.toThrow("越出工作区");
    expect(stored).toBe(false);
  });

  it.each([
    ["damaged.png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), /decode/i],
    ["unsupported.bin", Buffer.from([0, 1, 2, 3]), /binary/i],
  ] as const)("reports %s without returning binary noise", async (file, bytes, reason) => {
    await fs.writeFile(path.join(root, file), bytes);
    const result = await read.execute({ path: file }, ctx());
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(reason);
    expect(result.images).toBeUndefined();
  });

  it("decodes text even when an image extension and a split UTF-8 character suggest binary", async () => {
    const text = "a".repeat(1023) + "你好";
    await fs.writeFile(path.join(root, "text.png"), text, "utf8");
    const result = await read.execute({ path: "text.png" }, ctx());
    expect(result).toEqual({ content: `1\t${text}` });
  });
});
