import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readTurnReviewBytes, TURN_REVIEW_MAX_FILE_BYTES, TurnReviewReadError } from "../src/index.ts";

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "review-read-")); });
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 4 });
});

describe("快照与还原共用的有界读取", () => {
  it("严格区分空文件、不存在与不可读取的文件", async () => {
    const data = Buffer.from([0, 0xff, 0xde, 10]);
    const file = path.join(root, "x");
    expect(await readTurnReviewBytes(root, "x")).toBeNull();
    await fs.writeFile(file, "");
    expect(await readTurnReviewBytes(root, "x")).toEqual(Buffer.alloc(0));
    await fs.writeFile(file, data);
    expect(await readTurnReviewBytes(root, "x")).toEqual(data);
    vi.spyOn(fs, "open").mockRejectedValueOnce(new Error("private-value"));
    const error = await readTurnReviewBytes(root, "x").catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(TurnReviewReadError);
    expect(error).toMatchObject({ issue: "unverified" });
    expect(String(error)).not.toContain("private-value");
  });

  it("拒绝受保护路径、硬链接和超限文件，不分配正文缓冲区", async () => {
    const file = path.join(root, "x");
    await fs.writeFile(file, "");
    await fs.truncate(file, TURN_REVIEW_MAX_FILE_BYTES + 1);
    const open = vi.spyOn(fs, "open");
    await expect(readTurnReviewBytes(root, "x")).rejects.toMatchObject({ issue: "limit" });
    await fs.link(file, path.join(root, "copy"));
    for (const relative of ["copy", ".git/index", "../x", "x:stream"]) {
      await expect(readTurnReviewBytes(root, relative)).rejects.toMatchObject({ issue: "ignored" });
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("按剩余字节收紧单次读取，在打开文件之前拒绝超限", async () => {
    await fs.writeFile(path.join(root, "x"), "界");
    const open = vi.spyOn(fs, "open");
    for (const limit of [0, 2, -1, NaN, 2.5]) {
      await expect(readTurnReviewBytes(root, "x", limit)).rejects.toMatchObject({ issue: "limit" });
    }
    expect(open).not.toHaveBeenCalled();
    expect(await readTurnReviewBytes(root, "x", 3)).toEqual(Buffer.from("界"));
  });

  it("检查后换成长度完全相同的文件时拒绝将新内容当作原件", async () => {
    const file = path.join(root, "x");
    await fs.writeFile(file, "first");
    await fs.writeFile(path.join(root, "replacement"), "other");
    const open = fs.open;
    vi.spyOn(fs, "open").mockImplementationOnce(async (name, flags, mode) => {
      await fs.rename(path.join(root, "replacement"), file);
      return open(name, flags, mode);
    });
    await expect(readTurnReviewBytes(root, "x")).rejects.toMatchObject({ issue: "changed" });
  });
});
