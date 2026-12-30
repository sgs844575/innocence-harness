import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createWorkspaceWatcher, type WorkspaceFileEvent } from "../src/watcher.ts";
import { sha256Bytes } from "../src/content-store.ts";

// 只控制事件抵达和排队次序。工作区、联接、文件及字节读取均使用真实临时目录。
const handlers = vi.hoisted(() => new Map<string, (file: string) => void>());
vi.mock("chokidar", () => ({
  watch: () => ({
    on(name: string, handler: (file: string) => void) {
      handlers.set(name, handler);
      if (name === "ready") queueMicrotask(() => handler(""));
      return this;
    },
    async close() { handlers.clear(); },
  }),
}));

it("两个点开头的目录在事件排队期间变成联接，既不读取外部文件，也不将链接本身视作常规文件", async () => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "watcher-path-"));
  const root = path.join(base, "workspace");
  const folder = path.join(root, "..draft");
  const outside = path.join(base, "outside");
  await fs.mkdir(folder, { recursive: true });
  await fs.mkdir(outside);
  await fs.writeFile(path.join(folder, "item"), "old");
  await fs.writeFile(path.join(outside, "item"), "private");
  const canonical = await fs.realpath(root);
  const events: WorkspaceFileEvent[] = [];
  const watcher = createWorkspaceWatcher(root, { onEvent: (event) => events.push(event) });
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  try {
    await watcher.start();
    const regular = path.join(canonical, "..regular");
    await fs.writeFile(regular, "valid");
    const read = fs.readFile;
    const observed = vi.spyOn(fs, "readFile").mockImplementationOnce(async (file) => {
      await blocked;
      return read(file);
    });
    handlers.get("add")!(regular);
    handlers.get("change")!(path.join(canonical, "..draft", "item"));
    await fs.rename(folder, path.join(base, "saved"));
    await fs.symlink(outside, folder, "junction");
    handlers.get("add")!(path.join(canonical, "..draft"));
    release();
    await watcher.stop();
    expect(observed.mock.calls.map(([file]) => file)).toEqual([regular]);
    expect(events).toMatchObject([{ path: "..regular", beforeHash: null, afterHash: sha256Bytes(Buffer.from("valid")) }]);
  } finally {
    release();
    await watcher.stop();
    vi.restoreAllMocks();
    await fs.rm(base, { recursive: true, force: true });
  }
});
