import sync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createWriteTool } from "../src/write";
import { fixture } from "./path-fixture";

const args = { path: "src/file.txt", content: "完整内容\r\nsecond line\n" };

/** 在系统独占创建的前后制造竞态，同一用例覆盖异步和同步打开。 */
function aroundCreation(before?: () => void, after?: () => void) {
  const open = fs.open;
  const openSync = sync.openSync;
  vi.spyOn(fs, "open").mockImplementationOnce(async (...params) => {
    before?.();
    const handle = await open(...params);
    after?.();
    return handle;
  });
  vi.spyOn(sync, "openSync").mockImplementationOnce((...params) => {
    before?.();
    const fd = openSync(...params);
    after?.();
    return fd;
  });
}

it("已独占创建再收到中止仍完成原次写入，观察与实际文件一致", async () => {
  const { ctx, folder } = await fixture();
  const stop = new AbortController();
  const finish = vi.fn();
  const tool = createWriteTool({ observeWrite: () => finish });
  aroundCreation(undefined, () => stop.abort());
  const result = await tool.execute(args, { ...ctx("Write"), signal: stop.signal }).catch(() => undefined);
  expect(stop.signal.aborted).toBe(true);
  expect(await fs.readFile(path.join(folder, "file.txt"), "utf8")).toBe(args.content);
  expect(await fs.readdir(folder)).toEqual(["file.txt"]);
  expect(result).toBeDefined();
  expect(result?.isError).toBeFalsy();
  expect(finish).toHaveBeenCalledExactlyOnceWith(true);
});

it("独占创建前观察期间停止不产生文件，唯一结束通知为失败", async () => {
  const { ctx, folder } = await fixture();
  const stop = new AbortController();
  const finish = vi.fn();
  const tool = createWriteTool({ async observeWrite() { stop.abort(); return finish; } });
  await expect(tool.execute(args, { ...ctx("Write"), signal: stop.signal })).rejects.toMatchObject({ name: "AbortError" });
  expect(await fs.readdir(folder)).toEqual([]);
  expect(finish).toHaveBeenCalledExactlyOnceWith(false);
});

it("独占创建时父目录被换为联接，不向受限位置写入也不留下空文件", async () => {
  const { ctx, folder, outside } = await fixture();
  const finish = vi.fn();
  const tool = createWriteTool({ observeWrite: () => finish });
  aroundCreation(() => {
    sync.renameSync(folder, folder + "-original");
    sync.symlinkSync(outside, folder, "junction");
  });
  const result = await tool.execute(args, ctx("Write"));
  expect(result.isError).toBe(true);
  expect(await fs.readdir(outside)).toEqual([]);
  expect(finish).toHaveBeenCalledExactlyOnceWith(false);
});

it("在独占打开前另一写入者抢先创建，绝不覆盖或清理其文件", async () => {
  const { ctx, folder } = await fixture();
  const finish = vi.fn();
  const tool = createWriteTool({ observeWrite: () => finish });
  const target = path.join(folder, "file.txt");
  aroundCreation(() => sync.writeFileSync(target, "manual", "utf8"));
  const result = await tool.execute(args, ctx("Write"));
  expect(result.isError).toBe(true);
  expect(result.content).toContain("EEXIST");
  expect(await fs.readFile(target, "utf8")).toBe("manual");
  expect(finish).toHaveBeenCalledExactlyOnceWith(false);
});

it("新建后实际写入失败，清理本次空占位，保留错误并允许重新提交", async () => {
  const { ctx, folder } = await fixture();
  const finish = vi.fn();
  const tool = createWriteTool({ observeWrite: () => finish });
  vi.spyOn(sync, "writeFile").mockImplementationOnce(() => { throw new Error("ENOSPC"); });
  const result = await tool.execute(args, ctx("Write"));
  expect(result.isError).toBe(true);
  expect(result.content).toContain("ENOSPC");
  expect(await fs.readdir(folder)).toEqual([]);
  expect(finish).toHaveBeenCalledExactlyOnceWith(false);
  expect((await tool.execute(args, ctx("Write"))).isError).toBeFalsy();
  expect(await fs.readFile(path.join(folder, "file.txt"), "utf8")).toBe(args.content);
  expect(finish.mock.calls).toEqual([[false], [true]]);
});

it.each(["", "manual"])("独占打开后同名对象被替换，失败清理不误删替换对象 %j", async replacement => {
  const { ctx, folder } = await fixture();
  const finish = vi.fn();
  const tool = createWriteTool({ observeWrite: () => finish });
  const target = path.join(folder, "file.txt");
  aroundCreation(undefined, () => {
    sync.renameSync(target, target + ".moved");
    sync.writeFileSync(target, replacement, "utf8");
  });
  const result = await tool.execute(args, ctx("Write"));
  expect(result.isError).toBe(true);
  expect(await fs.readFile(target, "utf8")).toBe(replacement);
  expect(await fs.readFile(target + ".moved", "utf8")).toBe("");
  expect(finish).toHaveBeenCalledExactlyOnceWith(false);
});
