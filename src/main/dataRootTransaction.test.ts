import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FsContentStore } from "@innocenceharness/attachment-node";
import { encodeSessionMeta, encodeTurnV2 } from "@innocenceharness/harness-electron";
import { initAppDataRoot } from "./appDataRoot";
import { createDataRootMigration } from "./dataRootMigration";
import { TurnReviewArchive } from "./turnReviewArchive";
import { defaultDataRoot, readDataRootPointer } from "./userDataRoot";

vi.mock("electron", () => ({ app: { relaunch: vi.fn(), exit: vi.fn() } }));

let base: string, source: string, target: string, parent: string, pointerFile: string;
const session = path.join("sessions", "2026", "06", "02", "one.jsonl");
const sibling = path.join("sessions", "2026", "06", "02", "two.jsonl");
const settings = "harness-settings.json";
const index = "sessions.json";
const sidebar = "sidebar.json";
const objects = path.join("content", "index.json");
const saved = () => fs.readdirSync(target).filter((name) => name.startsWith(".migration-"));
const read = (root: string, relative: string) => fs.readFileSync(path.join(root, relative), "utf8");
function put(root: string, relative: string, value: string) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, value, "utf8");
}

function prepare(root: string, content: string) {
  const entries = ["one", "two"].map((id, i) => ({ id, createdAt: 100 + i, title: content }));
  for (const [i, relative] of [session, sibling].entries()) {
    put(root, relative, encodeSessionMeta(entries[i]!, "now") +
      encodeTurnV2("turn", "now", [{ role: "user", parts: [{ type: "text", text: content }] }]));
  }
  put(root, settings, JSON.stringify({ user: content }));
  put(root, index, JSON.stringify(entries));
  put(root, sidebar, JSON.stringify({ version: 1, order: ["one", "two"], archived: { one: content === "prior" } }));
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "copy-state-"));
  source = path.join(base, "source", ".innocence");
  parent = path.join(base, "destination");
  target = path.join(parent, ".innocence");
  pointerFile = path.join(source, "data-root.json");
  prepare(source, "current");
  prepare(target, "prior");
  put(source, "data-root.json", JSON.stringify({ root: source }));
  initAppDataRoot(source);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  initAppDataRoot(defaultDataRoot());
  fs.rmSync(base, { recursive: true, force: true });
});

async function start() {
  const migration = createDataRootMigration({ pointerFile });
  const value = await migration.preview(parent);
  if (!value.ok) throw new Error(value.error);
  return migration.confirm(parent, value.token);
}

function originals() {
  return [source, target].map((root) => [session, sibling, settings, index, sidebar].map((name) => read(root, name)));
}

function refusePointer(onAttempt?: () => void) {
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === pointerFile) {
      onAttempt?.();
      throw new Error("Pointer unavailable");
    }
    rename(from, to);
  });
}

it("第二份转录复制失败时恢复已替换的第一份与设置", async () => {
  const before = originals();
  const copy = fs.promises.copyFile;
  let intercepted = false;
  let first: string | undefined;
  vi.spyOn(fs.promises, "copyFile").mockImplementation(async (from, to, flags) => {
    const relative = [session, sibling].find((name) => path.join(source, name) === from);
    if (relative) {
      if (first) {
        intercepted = read(target, first).includes("current");
        throw new Error("Second copy unavailable");
      }
      first = relative;
    }
    return copy(from, to, flags);
  });
  expect(await start()).toEqual({ ok: false, error: "copy" });
  expect(intercepted).toBe(true);
  expect(originals()).toEqual(before);
  expect(saved()).toEqual([]);
  expect(readDataRootPointer(pointerFile)).toBe(source);
  expect(vi.getTimerCount()).toBe(0);
});

it("发布复核时检测到其他会话写入，保留外部写入并恢复原件", async () => {
  const before = originals();
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    rename(from, to);
    if (to === path.join(target, sidebar)) put(target, "sessions/new.jsonl", "outside");
  });
  expect(await start()).toEqual({ ok: false, error: "copy" });
  expect(originals()).toEqual(before);
  expect(read(target, "sessions/new.jsonl")).toBe("outside");
  expect(readDataRootPointer(pointerFile)).toBe(source);
  expect(saved()).toEqual([]);
});

it("普通文件替换已经发生且回执丢失时，仍能确认并撤回本次安装", async () => {
  const before = originals();
  const rename = fs.renameSync;
  let lost = false;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    rename(from, to);
    if (!lost && to === path.join(target, session)) {
      lost = true;
      throw new Error("No receipt");
    }
  });
  expect(await start()).toEqual({ ok: false, error: "copy" });
  expect(lost).toBe(true);
  expect(originals()).toEqual(before);
  expect(saved()).toEqual([]);
  expect(readDataRootPointer(pointerFile)).toBe(source);
});

it("指针明确未发布，恢复两侧文件、附件索引与同会话审查资料", async () => {
  const before = originals();
  for (const [root, id] of [[source, "new"], [target, "old"]] as const) {
    await new FsContentStore(path.join(root, "content")).put(Buffer.from(id));
    await new TurnReviewArchive(root).save({
      sessionId: "one", routeId: "main", turnId: id, workspaceRoot: base, issues: [],
      files: [{ path: "file", before: null, after: Buffer.from(id), sources: ["write"] }],
    });
  }
  const attachmentIndex = read(target, objects);
  let installed = false;
  refusePointer(() => {
    installed = read(target, index).includes("current") && read(target, session).includes("current") &&
      read(target, objects) !== attachmentIndex;
  });
  expect(await start()).toEqual({ ok: false, error: "copy" });
  expect(installed).toBe(true);
  expect(originals()).toEqual(before);
  expect(read(target, objects)).toBe(attachmentIndex);
  expect(readDataRootPointer(pointerFile)).toBe(source);
  expect(saved()).toEqual([]);
  for (const [root, id] of [[source, "new"], [target, "old"]] as const) {
    const readReview = new TurnReviewArchive(root);
    expect(await readReview.read("one", id, async (record, archive) =>
      Buffer.from(await archive.content(record.files[0]!.afterHash!)).toString("utf8"))).toBe(id);
  }
  expect(await new TurnReviewArchive(target).read("one", "new", async () => true)).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
}, 30_000);

it("对已被改写的目标不回滚，保留对应备份并继续恢复其他文件", async () => {
  const before = read(target, session);
  refusePointer(() => put(target, session, "edited after install"));
  expect(await start()).toEqual({ ok: false, error: "copy" });
  expect(read(target, session)).toBe("edited after install");
  expect(read(target, sibling)).toContain("prior");
  expect(read(target, settings)).toContain("prior");
  expect(saved()).toHaveLength(1);
  const backup = path.join(target, saved()[0]!);
  expect(read(backup, session)).toBe(before);
  expect(fs.existsSync(path.join(backup, sibling))).toBe(false);
});

it("回退时目录链已被替换成链接，不通过链接写入", async () => {
  const old = read(target, session);
  const folder = path.join(target, "sessions");
  const aside = path.join(base, "external");
  refusePointer(() => {
    fs.renameSync(folder, aside);
    fs.symlinkSync(aside, folder, "junction");
  });
  expect(await start()).toEqual({ ok: false, error: "copy" });
  expect(read(target, session)).toContain("current");
  expect(saved()).toHaveLength(1);
  expect(read(path.join(target, saved()[0]!), session)).toBe(old);
  expect(read(target, settings)).toContain("prior");
});

it("指针结果无法核实，既不回退也不处置旧文件的备份", async () => {
  const before = originals()[1];
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    rename(from, to);
    if (to === pointerFile) fs.writeFileSync(to, "unexpected");
  });
  expect(await start()).toEqual({ ok: false, error: "unclear" });
  expect(read(target, session)).toContain("current");
  expect(read(target, index)).toContain("current");
  expect(saved()).toHaveLength(1);
  const backup = path.join(target, saved()[0]!);
  expect([session, sibling, settings, index, sidebar].map((name) => read(backup, name))).toEqual(before);
  expect(vi.getTimerCount()).toBe(0);
});

it("成功切换后仅回收本次原件，既有备份不迁移也不清理", async () => {
  put(target, ".migration-earlier/retained", "keep");
  put(source, ".migration-unfinished/source", "source");
  expect(await start()).toEqual({ ok: true });
  expect(saved()).toEqual([".migration-earlier"]);
  expect(read(target, ".migration-earlier/retained")).toBe("keep");
  expect(read(target, session)).toContain("current");
  expect(readDataRootPointer(pointerFile)).toBe(target);
});
