import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FsContentStore } from "@innocenceharness/attachment-node";
import { encodeSessionMeta, encodeTurnV2 } from "@innocenceharness/harness-electron";
import { initAppDataRoot } from "./appDataRoot";
import { createDataRootMigration } from "./dataRootMigration";
import { createPendingInputStore } from "./pendingInputStore";
import { scanSessionFiles } from "./sessionFiles";
import { restoreSessionRecords } from "./sessionStartup";
import { loadSidebarIndex } from "./sidebarIndexStore";
import { TurnReviewArchive } from "./turnReviewArchive";
import { defaultDataRoot, readDataRootPointer } from "./userDataRoot";

const app = vi.hoisted(() => ({ relaunch: vi.fn(), exit: vi.fn() }));
vi.mock("electron", () => ({ app }));

let base: string, a: string, b: string, parent: string, pointerFile: string;
let migration: ReturnType<typeof createDataRootMigration>;
const createdAt = 1_827_201_600_000;
const turn = (text: string) => encodeTurnV2("t", "2026-12-01", [{ role: "user", parts: [{ type: "text", text }] }]);
const header = (id: string, time = createdAt) => encodeSessionMeta({ id, title: "same title", createdAt: time }, "now");

function put(root: string, relative: string, text: string) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return file;
}

function chat(root: string, id: string, text = "turn", folder = "sessions/2026/06/02") {
  return put(root, path.join(folder, id + ".jsonl"), header(id) + turn(text));
}

function boot(root: string) {
  initAppDataRoot(root);
  migration = createDataRootMigration({ pointerFile });
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "root-move-"));
  a = path.join(base, "a", ".innocence");
  parent = path.join(base, "b");
  b = path.join(parent, ".innocence");
  pointerFile = path.join(a, "data-root.json");
  fs.mkdirSync(a, { recursive: true });
  fs.mkdirSync(parent);
  boot(a);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  initAppDataRoot(defaultDataRoot());
  fs.rmSync(base, { recursive: true, force: true });
});

async function preview(chosen = parent) {
  const result = await migration.preview(chosen);
  expect(result).toMatchObject({ ok: true, current: chosen === parent ? a : b, target: path.join(chosen, ".innocence") });
  if (!result.ok) throw new Error(result.error);
  return result;
}

describe("只读核对", () => {
  it("新目标不创建；已有非会话资料也须确认。另选与取消都使旧票据失效", async () => {
    const first = await preview();
    expect(first).toMatchObject({ existing: false, additional: 0 });
    expect(fs.existsSync(b)).toBe(false);
    put(b, "custom", "unrelated");
    const second = await preview();
    expect(second).toMatchObject({ existing: true, additional: 0 });
    expect(await migration.confirm(parent, first.token)).toEqual({ ok: false, error: "changed" });
    migration.cancel();
    expect(await migration.confirm(parent, second.token)).toEqual({ ok: false, error: "changed" });
    expect(fs.readdirSync(b)).toEqual(["custom"]);
    expect(fs.readdirSync(a)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("计入缺索引的归档及旧布局主文件；路由、旁档、辅助会话和已提交暂存不重复计入", async () => {
    chat(a, "shared");
    chat(b, "shared", "before", "transcripts");
    chat(b, "extra", "hidden", "transcripts/transcripts");
    put(b, "transcripts/transcripts/extra_work.jsonl", turn("route"));
    put(b, "transcripts/transcripts/extra.subagents.jsonl", "[]\n");
    put(b, "transcripts/legacy.jsonl", turn("legacy body"));
    put(b, "sessions/auxiliary.jsonl", encodeSessionMeta({ id: "auxiliary", title: "", aux: true, createdAt }, "now"));
    put(b, "sidebar.json", JSON.stringify({ version: 1, order: ["extra"], archived: { extra: true } }));
    const nonce = "00000000-0000-0000-0000-000000000000";
    put(b, ".session-delete.removed." + nonce + ".done", "");
    put(b, "sessions/removed.jsonl." + nonce + ".deleting", header("removed"));
    const snapshot = fs.readdirSync(b, { recursive: true });
    const result = await preview();
    expect(result).toMatchObject({ existing: true, additional: 2 });
    expect(JSON.stringify(result)).not.toContain("legacy body");
    expect(fs.readdirSync(b, { recursive: true })).toEqual(snapshot);
    expect(fs.existsSync(pointerFile)).toBe(false);
  });

  it.each([
    ["sessions.json", "[", "unknown"],
    ["sessions.json", JSON.stringify([{ id: "one", createdAt }]), "unknown"],
    ["sessions/one.jsonl", "{}\n", "unknown"],
    ["sessions/one.jsonl", header("other"), "conflict"],
    ["sessions/one.jsonl", header("one", 55), "conflict"],
    ["sessions/one.jsonl", header("one", 55) + header("one"), "conflict"],
    [".session-delete.one.00000000-0000-0000-0000-000000000000.pending", "", "unknown"],
  ])("身份不明确时不发票据 %s %s", async (name, text, error) => {
    chat(a, "one");
    put(b, name, text);
    expect(await migration.preview(parent)).toEqual({ ok: false, current: a, target: b, error });
    expect(fs.readFileSync(path.join(b, name), "utf8")).toBe(text);
  });

  it("目标内多个日期桶同号或以路由命名的独立会话均须停止", async () => {
    chat(b, "same");
    chat(b, "same", "second file", "transcripts");
    expect(await migration.preview(parent)).toMatchObject({ ok: false, error: "conflict" });
    const c = path.join(base, "c");
    chat(path.join(c, ".innocence"), "main");
    chat(path.join(c, ".innocence"), "main_task");
    expect(await migration.preview(c)).toMatchObject({ ok: false, error: "conflict" });
  });

  it("两侧单独可读，合并后会吞掉另一主文件或复活旧路由时不能确认", async () => {
    chat(a, "main");
    chat(b, "main_task");
    expect(await migration.preview(parent)).toMatchObject({ ok: false, error: "conflict" });
    const c = path.join(base, "c", ".innocence");
    chat(c, "main");
    put(c, "sessions/2026/06/02/main_task.jsonl", turn("old task"));
    expect(await migration.preview(path.dirname(c))).toMatchObject({ ok: false, error: "conflict" });
  });

  it("源根已提交删除的会话在旧根仍有有效副本时必须提示", async () => {
    put(a, ".session-delete.archived.00000000-0000-0000-0000-000000000000.done", "");
    chat(b, "archived");
    expect(await preview()).toMatchObject({ existing: true, additional: 1 });
  });

  it.each(["origin", "destination", "other-bucket"])("禁止由迁移补齐孤立旁档的会话身份 %s", async (kind) => {
    const orphan = kind === "origin" ? a : b;
    chat(orphan === a ? b : a, "one");
    if (kind === "other-bucket") chat(orphan, "one", "old", "sessions/2025/01/01");
    const sidecar = put(orphan, "sessions/2026/06/02/one.subagents.jsonl", "[]\n");
    expect(await migration.preview(parent)).toMatchObject({ ok: false, error: "unknown" });
    expect(fs.readFileSync(sidecar, "utf8")).toBe("[]\n");
    expect(fs.existsSync(pointerFile)).toBe(false);
  });

  it("源根已提交删除且没有待发目录时拒绝旧根仍有投递资格的记录", async () => {
    put(a, ".session-delete.s.00000000-0000-0000-0000-000000000000.done", "");
    chat(b, "s");
    const store = createPendingInputStore(b);
    const pending = await store.put({
      sessionId: "s", sessionCreatedAt: createdAt, workspaceRoot: base, workspaceId: "a".repeat(64),
      routeId: "main", taskId: "", kind: "queue", text: "waiting", attachments: [], turnId: "msg_a",
    });
    expect(await migration.preview(parent)).toMatchObject({ ok: false, error: "conflict" });
    expect(fs.existsSync(path.join(a, "pending-inputs"))).toBe(false);
    expect(await store.list("s")).toEqual([pending]);
    await store.expire("s");
    expect(await preview()).toMatchObject({ existing: true, additional: 1 });
  }, 30_000);

  it("目标当前、嵌套、链接或不可写时不进入复制", async () => {
    expect(await migration.preview(path.dirname(a))).toMatchObject({ error: "same" });
    expect(await migration.preview(a)).toMatchObject({ error: "nested" });
    const nested = path.join(a, "..local");
    fs.mkdirSync(nested);
    expect(await migration.preview(nested)).toMatchObject({ error: "nested" });
    fs.mkdirSync(b);
    fs.chmodSync(b, 0o555);
    try { expect(await migration.preview(parent)).toMatchObject({ error: "readOnly" }); }
    finally { fs.chmodSync(b, 0o755); }
    fs.symlinkSync(a, path.join(b, "sessions"), "junction");
    expect(await migration.preview(parent)).toMatchObject({ error: "unsafe" });
  });

  it("相同大小的主转录内容改变、文件被硬链接代换都要重新核实", async () => {
    const extra = chat(b, "extra", "old");
    const { token } = await preview();
    const stat = fs.statSync(extra);
    fs.writeFileSync(extra, header("extra") + turn("new"), "utf8");
    fs.utimesSync(extra, stat.atime, stat.mtime);
    expect(await migration.confirm(parent, token)).toEqual({ ok: false, error: "changed" });
    fs.linkSync(extra, path.join(base, "other"));
    expect(await migration.preview(parent)).toMatchObject({ ok: false, error: "unsafe" });
    expect(fs.existsSync(pointerFile)).toBe(false);
  });
});

describe("确认与提交", () => {
  it.each(["source", "additional", "folder", "link", "pointer"])("拒绝复用已变更的核对结果 %s", async (kind) => {
    const source = chat(a, "shared");
    const extra = chat(b, "extra");
    const { token } = await preview();
    if (kind === "source") fs.appendFileSync(source, turn("different"));
    if (kind === "additional") fs.writeFileSync(extra, header("extra") + turn("edit"));
    if (kind === "pointer") put(a, "data-root.json", JSON.stringify({ root: a }));
    if (kind === "folder" || kind === "link") {
      fs.renameSync(b, b + "-old");
      if (kind === "folder") fs.cpSync(b + "-old", b, { recursive: true });
      else fs.symlinkSync(b + "-old", b, "junction");
    }
    const beforeCopy = vi.fn();
    expect(await migration.confirm(parent, token, beforeCopy)).toEqual({
      ok: false, error: kind === "link" ? "unsafe" : "changed",
    });
    expect(beforeCopy).not.toHaveBeenCalled();
    expect((await migration.confirm(parent, token)).ok).toBe(false);
    expect(fs.existsSync(pointerFile)).toBe(kind === "pointer");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("复制被中断时保留现有文件和原指针，不重启、不重复消费", async () => {
    const from = chat(a, "both", "new");
    const other = chat(b, "both", "old");
    const { token } = await preview();
    const beforeCopy = vi.fn();
    vi.spyOn(fs.promises, "copyFile").mockRejectedValueOnce(new Error("unavailable"));
    const first = migration.confirm(parent, token, beforeCopy);
    expect(await migration.confirm(parent, token, beforeCopy)).toEqual({ ok: false, error: "busy" });
    expect(await first).toEqual({ ok: false, error: "copy" });
    expect(beforeCopy).toHaveBeenCalledOnce();
    expect(fs.readFileSync(from, "utf8")).toContain("new");
    expect(fs.readFileSync(other, "utf8")).toContain("old");
    expect(fs.existsSync(pointerFile)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("复制中目标出现未确认的转录，不发布指针", async () => {
    chat(a, "one");
    const { token } = await preview();
    const copy = fs.promises.copyFile;
    vi.spyOn(fs.promises, "copyFile").mockImplementationOnce(async (...args) => {
      await copy(...args);
      chat(b, "new");
    });
    expect(await migration.confirm(parent, token)).toEqual({ ok: false, error: "copy" });
    expect(scanSessionFiles(b).has("new")).toBe(true);
    expect(fs.existsSync(pointerFile)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("原子替换后无法核实指针，不重启，不在原进程继续迁移", async () => {
    const { token } = await preview();
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      if (to === pointerFile) fs.writeFileSync(to, "unverified");
    });
    expect(await migration.confirm(parent, token)).toEqual({ ok: false, error: "unclear" });
    expect((await migration.preview(parent))).toMatchObject({ ok: false, error: "unclear" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("旧根独有会话的转录、归档、附件、审查可回查。共享会话跨桶覆盖，重启往返不恢复旧轮次", async () => {
    chat(a, "A");
    chat(a, "B", "edited");
    put(a, "sidebar.json", JSON.stringify({ version: 1, order: ["A", "B"], archived: { A: true } }));
    const prior = chat(b, "B", "obsolete", "sessions/2024/03/06");
    const legacy = chat(b, "C", "kept", "transcripts");
    put(b, "transcripts/C_work.jsonl", turn("task"));
    put(b, "transcripts/C.subagents.jsonl", "[]\n");
    put(b, "sidebar.json", JSON.stringify({ version: 1, order: ["B", "C"], archived: { B: true, C: true } }));
    const extra = await new FsContentStore(path.join(b, "content")).put(Buffer.from("retained"), "image/png");
    const ref = { key: extra.key, byteLength: extra.byteLength, mediaType: "image/png" };
    fs.appendFileSync(legacy, encodeTurnV2("next", "now", [{
      role: "user", parts: [{
        type: "attachment", source: ref, name: "image.png", representations: [{ kind: "image", content: ref }],
      }],
    }]));
    await new FsContentStore(path.join(a, "content")).put(Buffer.from("current"));
    await new TurnReviewArchive(b).save({
      sessionId: "C", routeId: "main", turnId: "first", workspaceRoot: base, issues: [],
      files: [{ path: "file", before: null, after: Buffer.from("retained"), sources: ["write"] }],
    });
    const first = await preview();
    expect(first.additional).toBe(1);
    expect(await migration.confirm(parent, first.token)).toEqual({ ok: true });
    expect(readDataRootPointer(pointerFile)).toBe(b);
    expect(app.relaunch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(app.relaunch).toHaveBeenCalledOnce();
    expect(app.exit).toHaveBeenCalledWith(0);
    expect(fs.readFileSync(prior, "utf8")).toContain("edited");
    expect(fs.readdirSync(b, { recursive: true }).filter((p) => path.basename(String(p)) === "B.jsonl")).toHaveLength(1);
    const verify = async (root: string) => {
      const { restored } = restoreSessionRecords(root);
      expect([...restored.keys()].sort()).toEqual(["A", "B", "C"]);
      const sidebar = loadSidebarIndex(path.join(root, "sidebar.json"), [...restored.values()].map(({ record }) => record));
      expect(sidebar.archived).toMatchObject({ A: true, B: false, C: true });
      const files = scanSessionFiles(root);
      expect(fs.readFileSync(files.get("B")!.file, "utf8")).not.toContain("obsolete");
      expect(fs.readFileSync(files.get("C")!.file, "utf8")).toContain("kept");
      expect(fs.readFileSync(files.get("C")!.file, "utf8")).toContain(extra.key);
      expect(fs.readFileSync(path.join(path.dirname(files.get("C")!.file), "C_work.jsonl"), "utf8")).toContain("task");
      expect(await new FsContentStore(path.join(root, "content")).has(extra.key)).toBe(true);
      expect(await new TurnReviewArchive(root).read("C", "first", async (r, archive) =>
        Buffer.from(await archive.content(r.files[0]!.afterHash!)).toString("utf8"))).toBe("retained");
    };
    await verify(b);
    boot(b);
    const back = await preview(path.dirname(a));
    expect(back.additional).toBe(0);
    expect(await migration.confirm(path.dirname(a), back.token)).toEqual({ ok: true });
    expect(readDataRootPointer(pointerFile)).toBe(a);
    await verify(a);
    boot(a);
    expect((await preview()).additional).toBe(0);
  }, 30_000);

  it("迁回已投递并移除的输入和失效审批不能再执行", async () => {
    chat(a, "s");
    const store = createPendingInputStore(a);
    const owner = {
      sessionId: "s", sessionCreatedAt: createdAt, workspaceRoot: base, workspaceId: "a".repeat(64),
      routeId: "main", taskId: "", turnId: "msg_a",
    };
    const waiting = await store.put({ ...owner, kind: "queue", text: "first", attachments: [] });
    const approval = await store.approvals.begin({
      ...owner, origin: "main", invocationId: "inv-1", tool: "other",
      callDigest: "a".repeat(64), argsDigest: "b".repeat(64),
    });
    expect(await migration.confirm(parent, (await preview()).token)).toEqual({ ok: true });
    boot(b);
    const targetStore = createPendingInputStore(b);
    expect(await targetStore.approvals.claim(approval)).toBeNull();
    const claim = await targetStore.claim(waiting, "msg_new");
    expect(claim).toMatchObject({ state: "claimed" });
    expect(await targetStore.remove(claim!)).toBe(true);
    const back = path.dirname(a);
    expect(await migration.confirm(back, (await preview(back)).token)).toEqual({ ok: true });
    expect(await createPendingInputStore(a).claim(waiting, "duplicate")).toBeNull();
    expect(await createPendingInputStore(a).approvals.claim(approval)).toBeNull();
  }, 30_000);
});
