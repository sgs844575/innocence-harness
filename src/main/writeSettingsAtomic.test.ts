import fs, { type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeSettingsAtomic } from "./writeSettingsAtomic";

let dir: string;
let file: string;
const original = '{ "uiFontSize": 14 }\n';
const next = JSON.stringify({ workspaceRoot: "项目目录", uiFontSize: 16 });

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(tmpdir(), "settings-write-"));
  file = path.join(dir, "harness-settings.json");
  await fs.writeFile(file, original, "utf8");
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

function interceptHandle(prepare: (handle: FileHandle) => void) {
  const open = fs.open;
  return vi.spyOn(fs, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    prepare(handle);
    return handle;
  });
}

describe("原子保存设置", () => {
  it("独占创建同目录的私有文件，完整写入、同步和关闭后才替换目标", async () => {
    const sync = vi.fn();
    const open = interceptHandle((handle) => {
      const flush = handle.sync.bind(handle);
      vi.spyOn(handle, "sync").mockImplementation(async () => { await flush(); sync(handle); });
    });
    const rename = fs.rename;
    const publish = vi.spyOn(fs, "rename").mockImplementationOnce(async (source, target) => {
      expect(sync).toHaveBeenCalledOnce();
      expect(sync.mock.calls[0]![0].fd).toBe(-1);
      expect(path.dirname(String(source))).toBe(dir);
      expect(source).not.toBe(file);
      expect(target).toBe(file);
      expect(await fs.readFile(source, "utf8")).toBe(next);
      expect(await fs.readFile(file, "utf8")).toBe(original);
      await rename(source, target);
    });
    await writeSettingsAtomic(file, next);
    expect(publish).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith(expect.any(String), "wx", 0o600);
    expect(await fs.readFile(file, "utf8")).toBe(next);
    await writeSettingsAtomic(file, original);
    expect(open.mock.calls[1]![0]).not.toBe(open.mock.calls[0]![0]);
    expect(await fs.readdir(dir)).toEqual([path.basename(file)]);
  });

  it("首次保存也能在缺失的目录中创建文件", async () => {
    const fresh = path.join(dir, "fresh", path.basename(file));
    await writeSettingsAtomic(fresh, next);
    expect(await fs.readFile(fresh, "utf8")).toBe(next);
    expect(await fs.readdir(path.dirname(fresh))).toEqual([path.basename(fresh)]);
  });

  it.each(["write", "sync", "close", "rename"])("%s 失败时原件不变、临时文件清理，随后可重试", async (step) => {
    const failure = Object.assign(new Error(step), { code: step === "rename" ? "EBUSY" : "ENOSPC" });
    if (step === "rename") {
      vi.spyOn(fs, "rename").mockRejectedValueOnce(failure);
    } else {
      interceptHandle((handle) => {
        if (step === "write") {
          vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
            await handle.write(next.slice(0, 6));
            throw failure;
          });
        } else if (step === "sync") {
          vi.spyOn(handle, "sync").mockRejectedValueOnce(failure);
        } else {
          const close = handle.close.bind(handle);
          vi.spyOn(handle, "close").mockImplementationOnce(async () => { await close(); throw failure; });
        }
      });
    }
    await expect(writeSettingsAtomic(file, next)).rejects.toBe(failure);
    expect(await fs.readFile(file, "utf8")).toBe(original);
    expect(await fs.readdir(dir)).toEqual([path.basename(file)]);
    vi.restoreAllMocks();
    await writeSettingsAtomic(file, next);
    expect(await fs.readFile(file, "utf8")).toBe(next);
  });

  it("临时文件被抢先占用时不覆盖也不移除别人的文件", async () => {
    const open = fs.open;
    const spy = vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      await fs.writeFile(args[0], "occupied", { encoding: "utf8", flag: "wx" });
      return open(...args);
    });
    await expect(writeSettingsAtomic(file, next)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await fs.readFile(file, "utf8")).toBe(original);
    expect(await fs.readFile(spy.mock.calls[0]![0], "utf8")).toBe("occupied");
  });

  it("清理遇到额外故障时仍向调用方报告原始提交错误", async () => {
    const failure = Object.assign(new Error("busy"), { code: "EBUSY" });
    vi.spyOn(fs, "rename").mockRejectedValueOnce(failure);
    const cleanup = vi.spyOn(fs, "unlink").mockRejectedValueOnce(new Error("cleanup failed"));
    await expect(writeSettingsAtomic(file, next)).rejects.toBe(failure);
    expect(cleanup).toHaveBeenCalledOnce();
    expect(cleanup.mock.calls[0]![0]).not.toBe(file);
    expect(await fs.readFile(file, "utf8")).toBe(original);
  });
});
