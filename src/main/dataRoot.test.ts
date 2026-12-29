// 数据存储位置：目标守卫、应用数据项复制、指针写入与 setDataRoot 编排。
import sync from "node:fs";
import { createPendingInputStore } from "./pendingInputStore";
import { existsSync, mkdirSync, mkdtempSync, promises as fs, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { appMock } = vi.hoisted(() => ({
  appMock: {
    relaunch: vi.fn(),
    exit: vi.fn(),
  },
}));

vi.mock("electron", () => ({
  app: {
    relaunch: appMock.relaunch,
    exit: appMock.exit,
  },
}));

import {
  copyAppDataEntries,
  guardDataRootTarget,
  setDataRoot,
  writeDataRootPointer,
} from "./dataRoot";
import { initAppDataRoot } from "./appDataRoot";
import { defaultDataRoot, readDataRootPointer } from "./userDataRoot";
import { TurnReviewArchive, turnReviewDirectory } from "./turnReviewArchive";
import { bindSessionTurn } from "./sessionTurnIdentity";
import type { ChatMessage } from "../shared/ipc";

const tempRoots: string[] = [];

function tempRoot(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "dataroot-"));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  // 数据根测试缝复位：不把已删除的临时根留给同 worker 的其他测试。
  initAppDataRoot(defaultDataRoot());
  while (tempRoots.length > 0) rmSync(tempRoots.pop()!, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe("guardDataRootTarget", () => {
  it("空值/非字符串拒绝", () => {
    expect(guardDataRootTarget("", "/data").ok).toBe(false);
    expect(guardDataRootTarget("   ", "/data").ok).toBe(false);
    expect(guardDataRootTarget(undefined, "/data").ok).toBe(false);
    expect(guardDataRootTarget(42, "/data").ok).toBe(false);
  });

  it("目标即当前根 / 互相包含都拒绝", () => {
    const base = tempRoot();
    const current = path.join(base, ".innocence");
    // target = parent/.innocence == current
    expect(guardDataRootTarget(base, current)).toMatchObject({ ok: false });
    // target 在当前根之内
    expect(guardDataRootTarget(current, current)).toMatchObject({ ok: false });
    // 当前根在 target 之内
    const parent = path.join(base, "p");
    mkdirSync(parent, { recursive: true });
    const deeperCurrent = path.join(parent, ".innocence", "deeper");
    expect(guardDataRootTarget(parent, deeperCurrent)).toMatchObject({ ok: false });
  });

  it("父目录不存在 / 不是目录都拒绝", () => {
    const base = tempRoot();
    const current = path.join(tempRoot(), ".innocence");
    expect(guardDataRootTarget(path.join(base, "missing"), current)).toMatchObject({
      ok: false,
      error: "directory does not exist",
    });
    const file = path.join(base, "a-file");
    writeFileSync(file, "x", "utf8");
    expect(guardDataRootTarget(file, current)).toMatchObject({ ok: false, error: "not a directory" });
  });

  it("合法父目录 → target = parent/.innocence", () => {
    const parent = tempRoot();
    const current = path.join(tempRoot(), ".innocence");
    const guard = guardDataRootTarget(parent, current);
    expect(guard).toEqual({ ok: true, target: path.join(path.resolve(parent), ".innocence") });
  });
});

describe("copyAppDataEntries", () => {
  const saved = (id: string, workspaceRoot: string) => ({
    sessionId: "live", routeId: "main", turnId: id, workspaceRoot, issues: [],
    files: [{ path: "file", before: null, after: Buffer.from(id), sources: ["write" as const] }],
  });

  it("来回迁移按源端清单替换，重发删除的轮次不会复活或占用重复序号", async () => {
    const a = tempRoot(), b = tempRoot();
    const first = new TurnReviewArchive(a);
    await first.save(saved("first", a));
    await first.save(saved("old", a));
    await copyAppDataEntries(a, b);
    const second = new TurnReviewArchive(b);
    const message: ChatMessage = { role: "assistant", id: "old", createdAt: 1, parts: [] };
    bindSessionTurn(message, message.id);
    await second.forget("live", [message]);
    await second.save(saved("edited", a));
    await copyAppDataEntries(b, a);
    const current = new TurnReviewArchive(a);
    expect(await current.read("live", "old", async () => true)).toBeNull();
    expect(await current.read("live", "edited", async () => true)).toBe(true);
    await current.save(saved("next", a));
    expect(await current.read("live", "next", async () => true)).toBe(true);
  }, 30_000);

  it("不认领没有归属且非空的同名目标目录", async () => {
    const source = tempRoot(), target = tempRoot();
    const dir = turnReviewDirectory(target, "live");
    await new TurnReviewArchive(source).save(saved("first", source));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "unknown"), "keep");
    await expect(copyAppDataEntries(source, target)).rejects.toThrow();
    expect(existsSync(path.join(dir, "owner"))).toBe(false);
    expect(readFileSync(path.join(dir, "unknown"), "utf8")).toBe("keep");
  }, 30_000);

  it("复制过程中发布新轮时拒绝切换，重试后两个快照均可读", async () => {
    const source = tempRoot(), target = tempRoot();
    const store = new TurnReviewArchive(source);
    await store.save(saved("first", source));
    const objects = path.join(turnReviewDirectory(source, "live"), "objects");
    const read = fs.readFile;
    let raced = false;
    const intercept = vi.spyOn(fs, "readFile").mockImplementation(async (file, options) => {
      const bytes = await read(file, options);
      if (!raced && path.dirname(String(file)) === objects) {
        raced = true;
        await store.save(saved("second", source));
      }
      return bytes;
    });
    try {
      await expect(copyAppDataEntries(source, target)).rejects.toThrow();
      expect(raced).toBe(true);
    } finally {
      intercept.mockRestore();
    }
    await copyAppDataEntries(source, target);
    const reader = new TurnReviewArchive(target);
    for (const id of ["first", "second"]) expect(await reader.read("live", id, async () => true)).toBe(true);
  }, 30_000);

  it("迁移后可在新根重开快照，不复制已提交删除的会话、临时文件和租约", async () => {
    const source = tempRoot(), target = tempRoot();
    const store = new TurnReviewArchive(source);
    const owner = { sessionId: "live", routeId: "main", turnId: "first", workspaceRoot: source };
    const data = { ...owner, issues: [], files: [{
      path: "sample.ts", sources: ["write" as const], before: null, after: Buffer.from("内容"),
    }] };
    await store.save(data);
    await store.save({ ...data, sessionId: "deleted" });
    writeFileSync(path.join(source, ".session-delete.deleted.00000000-0000-0000-0000-000000000000.done"), "");
    const rel = path.join("temp", "pending");
    writeFileSync(path.join(turnReviewDirectory(source, owner.sessionId), rel), "skip");
    await copyAppDataEntries(source, target);
    const read = async (root: string) => new TurnReviewArchive(root).read("live", "first", async (r, archive) =>
      Buffer.from(await archive.content(r.files[0]!.afterHash!)).toString("utf8"));
    expect(await read(target)).toBe("内容");
    expect(await read(source)).toBe("内容");
    expect(existsSync(path.join(turnReviewDirectory(target, "live"), rel))).toBe(false);
    expect(existsSync(turnReviewDirectory(target, "deleted"))).toBe(false);
    expect(existsSync(turnReviewDirectory(source, "deleted"))).toBe(true);
    if (process.platform !== "win32") expect(statSync(path.join(target, "turn-review")).mode & 0o077).toBe(0);
  }, 30_000);

  it("迁移遇到源目录或目标目录链接时拒绝读写外部数据", async () => {
    const source = tempRoot(), target = tempRoot(), outside = tempRoot();
    symlinkSync(outside, path.join(target, "turn-review"), "junction");
    mkdirSync(path.join(source, "turn-review"));
    await expect(copyAppDataEntries(source, target)).rejects.toThrow();
    await expect(copyAppDataEntries(target, source)).rejects.toThrow();
    const linked = tempRoot();
    mkdirSync(path.join(linked, "turn-review"));
    symlinkSync(outside, path.join(linked, "turn-review/temp"), "junction");
    await expect(copyAppDataEntries(source, linked)).rejects.toThrow();
  });

  it("preserves global subagent settings when the data root moves", async () => {
    const source = tempRoot(), target = tempRoot();
    const content = JSON.stringify([{ id: "review", systemPrompt: "Review changes carefully." }]);
    writeFileSync(path.join(source, "subagents.json"), content, "utf8");
    await copyAppDataEntries(source, target);
    expect(readFileSync(path.join(target, "subagents.json"), "utf8")).toBe(content);
  });

  it("preserves global memory when the application data root moves", async () => {
    const source = tempRoot();
    const target = tempRoot();
    mkdirSync(path.join(source, "memory"));
    writeFileSync(path.join(source, "memory", "preferences.md"), "Keep explanations concise.", "utf8");
    await copyAppDataEntries(source, target);
    expect(readFileSync(path.join(target, "memory", "preferences.md"), "utf8")).toBe("Keep explanations concise.");
    expect(existsSync(path.join(source, "memory", "preferences.md"))).toBe(true);
  });
  it("复制存在的应用数据项（含 sessions/ 树），缺项跳过", async () => {
    const source = path.join(tempRoot(), ".innocence");
    const parent = tempRoot();
    const target = path.join(parent, ".innocence");
    mkdirSync(path.join(source, "sessions", "2026", "09", "04"), { recursive: true });
    writeFileSync(path.join(source, "sessions.json"), "[]", "utf8");
    writeFileSync(path.join(source, "sessions", "2026", "09", "04", "s1.jsonl"), "{}\n", "utf8");
    // 非清单项不复制。
    writeFileSync(path.join(source, "Cookies"), "jar", "utf8");

    await copyAppDataEntries(source, target);

    expect(readFileSync(path.join(target, "sessions.json"), "utf8")).toBe("[]");
    expect(readFileSync(path.join(target, "sessions", "2026", "09", "04", "s1.jsonl"), "utf8")).toBe("{}\n");
    expect(existsSync(path.join(target, "Cookies"))).toBe(false);
    // 原根保持不动。
    expect(existsSync(path.join(source, "sessions.json"))).toBe(true);
  });

  it("复制失败抛错（部分复制可接受，调用方不重启）", async () => {
    const source = path.join(tempRoot(), ".innocence");
    mkdirSync(source, { recursive: true });
    writeFileSync(path.join(source, "sessions.json"), "[]", "utf8");
    // 目标根位置被文件占用 → cp 必失败。
    const blocker = path.join(tempRoot(), "blocker");
    writeFileSync(blocker, "x", "utf8");
    await expect(copyAppDataEntries(source, path.join(blocker, ".innocence"))).rejects.toThrow();
  });
});

describe("setDataRoot", () => {
  it("守卫失败 → ok:false 且不重启", async () => {
    initAppDataRoot(path.join(tempRoot(), ".innocence"));
    const result = await setDataRoot("");
    expect(result.ok).toBe(false);
    expect(appMock.relaunch).not.toHaveBeenCalled();
    expect(appMock.exit).not.toHaveBeenCalled();
  });

  it("成功路径：复制 + 写指针 + 300ms 后 relaunch/exit", async () => {
    vi.useFakeTimers();
    const source = path.join(tempRoot(), ".innocence");
    mkdirSync(source, { recursive: true });
    writeFileSync(path.join(source, "sessions.json"), "[]", "utf8");
    initAppDataRoot(source);
    const parent = tempRoot();
    const pointerFile = path.join(tempRoot(), "data-root.json");

    const result = await setDataRoot(parent, { pointerFile });
    expect(result).toEqual({ ok: true });

    const target = path.join(path.resolve(parent), ".innocence");
    expect(readFileSync(path.join(target, "sessions.json"), "utf8")).toBe("[]");
    // 指针重启解析可回读。
    expect(readDataRootPointer(pointerFile)).toBe(target);

    expect(appMock.relaunch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(appMock.relaunch).toHaveBeenCalledTimes(1);
    expect(appMock.exit).toHaveBeenCalledWith(0);
  });

  it("复制失败 → ok:false 且不重启、不写指针", async () => {
    const source = path.join(tempRoot(), ".innocence");
    mkdirSync(source, { recursive: true });
    writeFileSync(path.join(source, "sessions.json"), "[]", "utf8");
    initAppDataRoot(source);
    // 目标根位置被同名文件占用 → 复制必失败（守卫仍通过：父目录合法）。
    const parent = tempRoot();
    writeFileSync(path.join(parent, ".innocence"), "occupied", "utf8");
    const pointerFile = path.join(tempRoot(), "data-root.json");

    const result = await setDataRoot(parent, { pointerFile });
    expect(result.ok).toBe(false);
    expect(appMock.relaunch).not.toHaveBeenCalled();
    expect(existsSync(pointerFile)).toBe(false);
    // 原根保持不动。
    expect(readFileSync(path.join(source, "sessions.json"), "utf8")).toBe("[]");
  });
});

describe("writeDataRootPointer", () => {
  it("写入可读回的指针文件（目录自动创建）", () => {
    const dir = tempRoot();
    const pointer = path.join(dir, "nested", "data-root.json");
    writeDataRootPointer(pointer, "D:\\data\\.innocence");
    expect(JSON.parse(readFileSync(pointer, "utf8"))).toEqual({ root: "D:\\data\\.innocence" });
  });
});


describe("重启投递的数据根归属", () => {
  it("新根已经处理输入，指针随后损坏时默认根不能重放", async () => {
    const base = tempRoot();
    const a = path.join(base, ".innocence");
    const b = path.join(tempRoot(), ".innocence");
    initAppDataRoot(a);
    const source = createPendingInputStore(a);
    const draft = {
      sessionId: "s_offline", sessionCreatedAt: 42, workspaceRoot: base, workspaceId: "a".repeat(64),
      routeId: "main", taskId: "", kind: "queue" as const, text: "keep", attachments: [],
    };
    const first = await source.put({ ...draft, turnId: "msg_a" });
    const second = await source.put({ ...draft, turnId: "msg_b" });
    const file = path.join("sessions", "2026", "12", "29", "s_offline.jsonl");
    const original = '{"type":"session-meta","id":"s_offline"}\n';
    const latest = original + '{"type":"turn","turnId":"msg_new","messages":[{"role":"user","parts":[{"type":"text","text":"keep"}]}]}\n';
    mkdirSync(path.dirname(path.join(a, file)), { recursive: true });
    writeFileSync(path.join(a, file), original, "utf8");
    const pointerFile = path.join(a, "data-root.json");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      expect(await setDataRoot(path.dirname(b), { pointerFile })).toEqual({ ok: true });
      expect(readDataRootPointer(pointerFile)).toBe(b);
      const target = createPendingInputStore(b);
      const claimed = await target.claim(first, "msg_new");
      expect(claimed).toMatchObject({ state: "claimed" });
      writeFileSync(path.join(b, file), latest, "utf8");
      expect(await target.remove(claimed!)).toBe(true);
      expect(await target.remove(second)).toBe(true);
      writeFileSync(pointerFile, "{", "utf8");
      const fallback = createPendingInputStore(readDataRootPointer(pointerFile) ?? defaultDataRoot(base));
      expect(await fallback.claim(first, "duplicate")).toBeNull();
      expect(await fallback.claim(second, "discarded")).toBeNull();
      expect(await fallback.list(first.sessionId)).toMatchObject([{ state: "expired" }, { state: "expired" }]);
      expect((await setDataRoot(path.dirname(b), { pointerFile })).ok).toBe(false);
      expect(readFileSync(path.join(b, file))).toEqual(Buffer.from(latest));
      expect(readFileSync(path.join(a, file))).toEqual(Buffer.from(original));
      expect(await fallback.claim(first, "again")).toBeNull();
      expect(readFileSync(pointerFile, "utf8")).toBe("{");
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);

  it("指针的原子替换未提交，原先的指针与输入不受影响", async () => {
    const dir = tempRoot();
    const source = path.join(dir, ".innocence");
    const pointerFile = path.join(dir, "data-root.json");
    initAppDataRoot(source);
    writeDataRootPointer(pointerFile, source);
    const store = createPendingInputStore(source);
    const waiting = await store.put({
      sessionId: "s_write", sessionCreatedAt: 42, workspaceRoot: dir, workspaceId: "b".repeat(64),
      routeId: "main", taskId: "", kind: "steer", turnId: "msg_a", text: "preserve", attachments: [],
    });
    const rename = sync.renameSync;
    const spy = vi.spyOn(sync, "renameSync").mockImplementation((a, b) => {
      if (b === pointerFile) throw new Error("read-only");
      rename(a, b);
    });
    try {
      const parent = tempRoot();
      expect((await setDataRoot(parent, { pointerFile })).ok).toBe(false);
      expect(readDataRootPointer(pointerFile)).toBe(source);
      expect(await store.claim(waiting, "local")).toMatchObject({ state: "claimed" });
      const dest = createPendingInputStore(path.join(parent, ".innocence"));
      expect(await dest.claim(waiting, "other")).toBeNull();
    } finally {
      spy.mockRestore();
    }
  }, 30_000);
});


it("指针已原子发布而回执失败，回读一致时确认成功", () => {
  const root = tempRoot();
  const pointer = path.join(root, "data-root.json");
  const original = sync.renameSync;
  const spy = vi.spyOn(sync, "renameSync").mockImplementation((a, b) => {
    original(a, b);
    if (b === pointer) throw new Error("No receipt");
  });
  try {
    expect(writeDataRootPointer(pointer, root)).toBe(true);
    expect(readDataRootPointer(pointer)).toBe(root);
    expect(sync.readdirSync(root)).toEqual(["data-root.json"]);
  } finally {
    spy.mockRestore();
  }
});
