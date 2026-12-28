import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeSessionMeta, encodeTurnV2 } from "@innocenceharness/harness-electron";
import { deleteSessionFiles, recoverSessionDeletions } from "./sessionDeletion";
import { sessionFileInTree, sessionsRoot } from "./sessionFiles";
import {
  createSession, deleteSession, getSessionTranscriptPath, getSidebarState, initSessionStore, listMessages, listSessions,
} from "./sessions";

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(tmpdir(), "session-deletion-"));
  initSessionStore(dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const busy = () => Object.assign(new Error("private-file-marker"), { code: "EBUSY" });

function fixture() {
  const { id } = createSession({ title: "原会话" });
  const file = getSessionTranscriptPath(id)!;
  const sidecar = path.join(path.dirname(file), id + ".subagents.jsonl");
  const route = path.join(path.dirname(file), id + "_child.jsonl");
  fs.appendFileSync(file, encodeTurnV2("first", "t1", [
    { role: "user", parts: [{ type: "text", text: "旧问题" }] },
    { role: "assistant", parts: [{ type: "text", text: "旧回复" }] },
  ]), "utf8");
  fs.writeFileSync(sidecar, "event\n", "utf8");
  fs.writeFileSync(route, "route\n", "utf8");
  return { id, file, sidecar, route, index: path.join(dir, "sessions.json") };
}

describe("会话删除一致性", () => {
  it.each(["file", "sidecar", "route", "index"] as const)("%s 被锁时保留整组文件和列表，解锁后可重试", (target) => {
    const group = fixture();
    const paths = [group.file, group.sidecar, group.route, group.index];
    const bytes = paths.map((file) => fs.readFileSync(file));
    const before = listSessions();
    const sidebar = getSidebarState();
    const rename = fs.renameSync;
    const block = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(target === "index" ? to : from) === group[target]) throw busy();
      rename(from, to);
    });
    expect(() => deleteSession(group.id)).toThrow(/^Could not delete session$/);
    block.mockRestore();
    expect(listSessions()).toEqual(before);
    expect(getSidebarState()).toEqual(sidebar);
    expect(paths.map((file) => fs.readFileSync(file))).toEqual(bytes);
    initSessionStore(dir);
    expect(listMessages(group.id)).toHaveLength(2);
    deleteSession(group.id);
    initSessionStore(dir);
    expect(listSessions()).toEqual([]);
    expect(fs.readdirSync(path.dirname(group.file))).toEqual([]);
  });

  it("同编号旧目录副本及路由一起删除，重启不会重新迁入", () => {
    const group = fixture();
    const legacy = path.join(dir, "transcripts", "transcripts");
    fs.mkdirSync(legacy, { recursive: true });
    for (const file of [group.file, group.route, group.sidecar]) fs.copyFileSync(file, path.join(legacy, path.basename(file)));
    const peer = createSession({ title: "其他会话" });
    deleteSession(group.id);
    initSessionStore(dir);
    expect(listSessions().map((session) => session.id)).toEqual([peer.id]);
    expect(fs.existsSync(path.join(legacy, path.basename(group.file)))).toBe(false);
  });

  it("跨日期同编号原件和路由一并清理，保留相邻编号和损坏备份", () => {
    const { file, id, route } = fixture();
    const duplicate = sessionFileInTree(sessionsRoot(dir), id, 42);
    fs.mkdirSync(path.dirname(duplicate), { recursive: true });
    fs.copyFileSync(file, duplicate);
    fs.copyFileSync(route, path.join(path.dirname(duplicate), path.basename(route)));
    const untouched = [file + ".corrupt-100", path.join(path.dirname(file), id + "1.jsonl")];
    for (const peer of untouched) fs.writeFileSync(peer, "keep", "utf8");
    deleteSession(id);
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readdirSync(path.dirname(duplicate))).toEqual([]);
    expect(untouched.map((peer) => fs.readFileSync(peer, "utf8"))).toEqual(["keep", "keep"]);
  });

  it("中断的回滚能在下次启动补齐，绝不覆盖同名新文件", () => {
    const { id, file, sidecar, route } = fixture();
    const before = [file, sidecar, route].map((name) => fs.readFileSync(name));
    const rename = fs.renameSync;
    const fail = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === file) throw busy();
      rename(from, to);
    });
    expect(() => deleteSessionFiles(dir, id, file, () => { throw busy(); })).toThrow(/^Could not delete session$/);
    fail.mockRestore();
    expect(fs.existsSync(file)).toBe(false);
    fs.writeFileSync(file, "newer", "utf8");
    recoverSessionDeletions(dir);
    expect(fs.readFileSync(file, "utf8")).toBe("newer");
    expect(() => deleteSessionFiles(dir, id, file, () => {})).toThrow();
    fs.unlinkSync(file);
    recoverSessionDeletions(dir);
    expect([file, sidecar, route].map((name) => fs.readFileSync(name))).toEqual(before);
    expect(fs.readdirSync(dir).some((name) => name.startsWith(".session-delete"))).toBe(false);
  });

  it("已提交的清理失败时暂存文件不参与扫描，启动后最终清理", () => {
    const { file, id } = fixture();
    const remove = fs.rmSync;
    const fail = vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (String(target).endsWith(".deleting")) throw busy();
      remove(target, options);
    });
    deleteSession(id);
    fail.mockRestore();
    const staged = fs.readdirSync(path.dirname(file));
    expect(staged).toHaveLength(3);
    expect(staged.every((name) => name.endsWith(".deleting"))).toBe(true);
    initSessionStore(dir);
    expect(listSessions()).toEqual([]);
    expect(fs.readdirSync(path.dirname(file))).toEqual([]);
    expect(fs.readdirSync(dir).some((name) => name.startsWith(".session-delete"))).toBe(false);
  });

  it("不采用越界、错误主文件或经由目录链接指向的索引路径", () => {
    const { id, file, route } = fixture();
    const outside = path.join(dir, "other");
    const external = path.join(outside, id + ".jsonl");
    fs.mkdirSync(outside);
    fs.writeFileSync(external, "external", "utf8");
    const alias = path.join(sessionsRoot(dir), "alias");
    fs.symlinkSync(outside, alias, "junction");
    const commit = vi.fn();
    for (const bad of [external, route, path.join(alias, id + ".jsonl")]) {
      expect(() => deleteSessionFiles(dir, id, bad, commit)).toThrow();
    }
    expect(() => deleteSessionFiles(dir, "../" + id, file, commit)).toThrow();
    expect(commit).not.toHaveBeenCalled();
    expect(fs.readFileSync(external, "utf8")).toBe("external");
    expect(fs.existsSync(file)).toBe(true);
  });

  it.each([0, 90_000])("同前缀的其他主转录不属于路由，不得误删（前置 %i 字节）", (padding) => {
    const { file, id, route } = fixture();
    fs.writeFileSync(route, " ".repeat(padding) + "\n" +
      encodeSessionMeta({ id: id + "_child", title: "独立会话", createdAt: 42 }, "t0"), "utf8");
    const commit = vi.fn();
    expect(() => deleteSessionFiles(dir, id, file, commit)).toThrow();
    expect(() => deleteSessionFiles(dir, id + "_child", route, commit)).toThrow();
    expect(commit).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(route)).toBe(true);
  });

  it("索引独有的空会话可删除，已知主文件暂缺则拒绝", () => {
    const commit = vi.fn();
    const id = "sess_empty";
    const known = sessionFileInTree(sessionsRoot(dir), id, 42);
    expect(() => deleteSessionFiles(dir, id, known, commit)).toThrow();
    deleteSessionFiles(dir, id, undefined, commit);
    expect(commit).toHaveBeenCalledOnce();
  });

  it("目录枚举失败时不提交索引或删除已有文件", () => {
    const { id, file } = fixture();
    const commit = vi.fn();
    vi.spyOn(fs, "readdirSync").mockImplementationOnce(() => { throw busy(); });
    expect(() => deleteSessionFiles(dir, id, file, commit)).toThrow(/^Could not delete session$/);
    expect(commit).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(true);
  });
});
