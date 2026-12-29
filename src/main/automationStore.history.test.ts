import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AutomationDefinition, AutomationRun } from "@innocenceharness/harness-automation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAutomationStore } from "./automationStore";
import { newAutomationOwner, readAutomationOwner, writeAutomationOwner } from "./automationOwnership";

const target = {
  sessionId: "sess_target", sessionCreatedAt: 1, routeId: "main", taskId: "", workspaceId: "a".repeat(64),
};
const plain: AutomationDefinition = {
  id: "automation-1", name: "Review",
  candidate: {
    trigger: { kind: "manual", expression: "manual" },
    actions: [{ kind: "review", command: "Review pending tasks" }], constraints: [], reviewSummary: "Review changes.",
  },
  enabled: true, createdAt: 1, updatedAt: 2,
};
function run(status: AutomationRun["status"], reservedAt: number): AutomationRun {
  return {
    id: "automation_" + randomUUID(), definitionUpdatedAt: 2, trigger: "manual", target, reservedAt, status,
    ...(!["reserved", "interrupted"].includes(status) && { startedAt: reservedAt + 1 }),
    ...(!["reserved", "running"].includes(status) && { endedAt: reservedAt + 2 }),
  };
}
function tracked(history: AutomationRun[]): AutomationDefinition {
  return {
    ...plain, targetSessionId: target.sessionId, target, independent: true, maxRuns: 1, history,
    runCount: history.filter((entry) => entry.startedAt !== undefined).length,
  };
}
const document = (definitions: unknown[], revision = 1) => ({ version: 2, revision, definitions });
const startup = { recoverInterrupted: true };

let dir: string;
let file: string;
const raw = () => fs.readFileSync(file, "utf8");
const write = (value: unknown) => fs.writeFileSync(file, JSON.stringify(value), "utf8");

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), "automation-history-")));
  file = path.join(dir, "automations.json");
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

describe("自动化历史文档", () => {
  it("旧文档和扩展不因普通保存升级，新增进度后整体升版并持久保留版本", () => {
    const legacy = {
      ...plain, custom: { preserved: 1 }, loop: { loopFile: "checklist.md" },
      candidate: { ...plain.candidate, trigger: { kind: "schedule", expression: "daily" }, extra: "legacy" },
    };
    const extra = { metadata: ["legacy", 2] };
    write({ ...extra, version: 1, definitions: [legacy] });
    const store = createAutomationStore(file, startup);
    expect(store.list()).toEqual([legacy]);
    const paused = { ...store.list()[0]!, enabled: false, updatedAt: 3 };
    store.save(paused);
    expect(JSON.parse(raw())).toEqual({ ...extra, version: 1, definitions: [paused] });
    const next = { ...paused, maxRuns: 3, runCount: 0, history: [] };
    store.save(next);
    expect(JSON.parse(raw())).toEqual({ ...extra, ...document([next]) });
    store.save({ ...next, maxRuns: 4, updatedAt: 4 });
    expect(JSON.parse(raw())).toMatchObject({ ...extra, version: 2, revision: 2 });
    expect(store.remove(plain.id)).toBe(true);
    expect(JSON.parse(raw())).toEqual({ ...extra, ...document([], 3) });
    expect(store.remove(plain.id)).toBe(false);
    expect(JSON.parse(raw()).revision).toBe(3);
  });

  it("仅启动宿主一次性收尾未决运行，未启动不计次，终态和旧目标不被覆盖", () => {
    vi.spyOn(Date, "now").mockReturnValue(8);
    const first = tracked([run("completed", 2), run("reserved", 3), run("running", 10)]);
    first.runCount = 43;
    const other = { ...tracked([run("reserved", 4)]), id: "second", enabled: false };
    const initial = document([first, other], 7);
    write(initial);
    expect(createAutomationStore(file).list()).toEqual(initial.definitions);
    expect(JSON.parse(raw())).toEqual(initial);
    const rename = vi.spyOn(fs, "renameSync");
    const store = createAutomationStore(file, startup);
    const [finished, interrupted] = store.list();
    expect(finished!.history).toEqual([
      first.history![0],
      { ...first.history![1], status: "interrupted", endedAt: 8 },
      { ...first.history![2], status: "unknown", endedAt: 11 },
    ]);
    expect(finished!.runCount).toBe(43);
    expect(finished!.updatedAt).toBe(first.updatedAt);
    expect(interrupted).toMatchObject({ enabled: false, runCount: 0, history: [{ status: "interrupted", endedAt: 8 }] });
    expect(JSON.parse(raw())).toEqual(document(store.list(), 8));
    expect(createAutomationStore(file, startup).list()).toEqual(store.list());
    expect(rename).toHaveBeenCalledOnce();
  });

  it("恢复收尾失败时保持原字节，不向调用方暴露路径或原文，可以重新打开重试", () => {
    const first = tracked([run("running", 1)]);
    write(document([first]));
    const old = raw();
    const fail = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("private task"); });
    expect(() => createAutomationStore(file, startup)).toThrow(/^Could not read automations$/);
    expect(raw()).toBe(old);
    expect(fs.readdirSync(dir)).toEqual(["automations.json"]);
    fail.mockRestore();
    expect(createAutomationStore(file, startup).list()[0]!.history![0]).toMatchObject({ status: "unknown" });
  });

  it("保留最近一百条完整历史与更高累积数，禁止超量、跨定义复用运行编号和附带正文", () => {
    const store = createAutomationStore(file);
    const first = tracked(Array.from({ length: 100 }, (_, i) => run("completed", i + 1)));
    first.runCount = 320;
    store.save(first);
    const old = raw();
    const fresh = createAutomationStore(file);
    const [copy] = fresh.list();
    expect(copy).toEqual(first);
    copy!.history![0]!.status = "running";
    copy!.target!.sessionId = "wrong";
    expect(fresh.list()).toEqual([first]);
    expect(() => fresh.save({ ...first, history: [...first.history!, run("completed", 101)] })).toThrow();
    expect(() => fresh.save({ ...first, id: "another" })).toThrow();
    const leaked = { ...first.history![0], reply: "private reply" };
    expect(() => fresh.save({ ...first, history: [leaked as AutomationRun] })).toThrow(/^Could not save automations$/);
    expect(fresh.list()).toEqual([first]);
    expect(raw()).toBe(old);
  });

  it("同一时刻多实例写入、同名同字节换件和原位修改都不能被旧快照覆盖", () => {
    const first = createAutomationStore(file);
    const empty = createAutomationStore(file);
    first.save(plain);
    expect(() => empty.save({ ...plain, id: "second" })).toThrow();
    const observer = createAutomationStore(file);
    const next = { ...plain, maxRuns: 2, updatedAt: 3 };
    first.save(next);
    expect(() => observer.remove(plain.id)).toThrow();
    expect(observer.list()).toEqual([plain]);
    const saved = raw();
    const other = path.join(dir, "other");
    fs.renameSync(file, other);
    fs.copyFileSync(other, file);
    expect(() => first.save(plain)).toThrow();
    expect(raw()).toBe(saved);
    const stale = createAutomationStore(file);
    fs.writeFileSync(file, saved.replace("Review", "Edited"), "utf8");
    expect(() => stale.remove(plain.id)).toThrow();
    expect(raw()).toContain("Edited");
  });

  it("拒绝无效版本、目标、次数、未知运行状态、跨定义重复编号和非规范编码", () => {
    const definition = tracked([run("running", 8)]);
    const current = definition.history![0]!;
    for (const input of [
      document([definition], 0), document([definition], 1.5), document([definition], Number.MAX_SAFE_INTEGER + 1),
      { version: 1, definitions: [definition] }, { version: 3, definitions: [definition] },
      document([definition, { ...definition, id: "other" }]),
      document([{ ...definition, targetSessionId: "sess_different" }]),
      document([{ ...plain, targetSessionId: "../session" }]),
      document([{ ...definition, maxRuns: 0 }]), document([{ ...definition, runCount: 0 }]),
      document([{ ...definition, history: [{ ...current, startedAt: 1 }] }]),
      document([{ ...definition, history: [{ ...current, status: "bad" }] }]),
      document([{ ...definition, history: [{ ...current, message: "private task" }] }]),
    ]) {
      write(input);
      expect(() => createAutomationStore(file, startup)).toThrow(/^Could not read automations$/);
      expect(raw()).toBe(JSON.stringify(input));
    }
    const bytes = Buffer.from(JSON.stringify({ version: 1, definitions: [plain] }));
    bytes[bytes.indexOf("Review")] = 0xff;
    fs.writeFileSync(file, bytes);
    expect(() => createAutomationStore(file)).toThrow(/^Could not read automations$/);
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it("超长文档在读取前停止，历史兼容不增加定义数量上限", () => {
    write(document([]));
    fs.truncateSync(file, 64 * 1024 * 1024 + 1);
    const read = vi.spyOn(fs, "readSync");
    expect(() => createAutomationStore(file)).toThrow();
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
    write({ version: 1, definitions: Array.from({ length: 1001 }, (_, i) => ({ ...plain, id: "legacy-" + i })) });
    expect(createAutomationStore(file).list()).toHaveLength(1001);
  });

  it("拒绝父级联接、同名目录替换和额外硬链接，原件不动", () => {
    const jobs = path.join(dir, "jobs");
    const backup = path.join(dir, "backup");
    const alias = path.join(dir, "alias");
    fs.mkdirSync(jobs);
    file = path.join(jobs, "automations.json");
    const store = createAutomationStore(file);
    store.save(plain);
    const old = raw();
    fs.symlinkSync(jobs, alias, "junction");
    expect(() => createAutomationStore(path.join(alias, "automations.json"))).toThrow();
    fs.unlinkSync(alias);
    fs.linkSync(file, alias);
    expect(() => createAutomationStore(file)).toThrow();
    expect(() => store.remove(plain.id)).toThrow();
    fs.unlinkSync(alias);
    fs.renameSync(jobs, backup);
    fs.mkdirSync(jobs);
    fs.renameSync(path.join(backup, "automations.json"), file);
    expect(() => store.save(plain)).toThrow();
    expect(raw()).toBe(old);
  });

  it("写稳前后拒绝磁盘变化，失败仅清理本次临时文件；替换成功的丢失回执可核实", () => {
    const store = createAutomationStore(file);
    store.save(plain);
    const old = raw();
    const fail = vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => { throw new Error("private task"); });
    expect(() => store.remove(plain.id)).toThrow(/^Could not save automations$/);
    expect(raw()).toBe(old);
    expect(fs.readdirSync(dir)).toEqual(["automations.json"]);
    fail.mockRestore();
    const change = vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
      fs.writeFileSync(file, old.replace("Review", "Edited"), "utf8");
    });
    expect(() => store.save(plain)).toThrow();
    expect(store.list()).toEqual([plain]);
    expect(raw()).toContain("Edited");
    change.mockRestore();
    const rename = fs.renameSync;
    const lost = vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      rename(from, to);
      throw new Error("private task");
    });
    const fresh = createAutomationStore(file);
    const newer = { ...plain, updatedAt: 4 };
    fresh.save(newer);
    expect(JSON.parse(raw()).definitions).toEqual([newer]);
    expect(fresh.list()).toEqual([newer]);
    lost.mockRestore();
  });

  it("临时文件被同名替换时不发布，也不清理外部替换件", () => {
    const store = createAutomationStore(file);
    store.save(plain);
    const original = raw();
    const displaced = path.join(dir, "displaced");
    let swapped = "";
    const sync = fs.fsyncSync;
    vi.spyOn(fs, "fsyncSync").mockImplementationOnce((fd) => {
      sync(fd);
      swapped = path.join(dir, fs.readdirSync(dir).find((name) => name.endsWith(".tmp"))!);
      fs.renameSync(swapped, displaced);
      fs.copyFileSync(displaced, swapped);
    });
    expect(() => store.remove(plain.id)).toThrow();
    expect(fs.readFileSync(swapped, "utf8")).toEqual(fs.readFileSync(displaced, "utf8"));
    expect(raw()).toBe(original);
    expect(store.list()).toEqual([plain]);
  });

  it("完整编辑沿用旧扩展，拒绝旧定义时间、计数回退与版本溢出", () => {
    const trackedOne = tracked([run("completed", 3)]);
    trackedOne.runCount = 10;
    write(document([{ ...trackedOne, custom: { opaque: true } }]));
    const store = createAutomationStore(file);
    const current = { ...trackedOne, updatedAt: 8, name: "New" };
    store.save(current);
    expect(store.list()).toEqual([{ ...current, custom: { opaque: true } }]);
    expect(() => store.save(trackedOne)).toThrow();
    expect(() => store.save({ ...current, runCount: 1 })).toThrow();
    write(document([current], Number.MAX_SAFE_INTEGER));
    const old = raw();
    expect(() => createAutomationStore(file).remove(current.id)).toThrow();
    expect(raw()).toBe(old);
  });

  it("已有预约和运行时须预留后续提交版本，剩余版本不足时拒绝登记和编辑", () => {
    const max = Number.MAX_SAFE_INTEGER;
    const reserved = tracked([run("reserved", 3)]);
    write(document([plain], max - 1));
    expect(() => createAutomationStore(file).save(reserved)).toThrow();
    expect(JSON.parse(raw())).toEqual(document([plain], max - 1));

    write(document([plain], max - 3));
    const store = createAutomationStore(file);
    store.save(reserved);
    expect(() => store.save({ ...reserved, updatedAt: 4, enabled: false })).toThrow();
    const running = { ...reserved.history![0]!, status: "running" as const, startedAt: max - 1 };
    store.save(tracked([running]));
    expect(() => store.save({ ...plain, id: "other" })).toThrow();
    store.save(tracked([{ ...running, endedAt: max, status: "completed" }]));
    expect(JSON.parse(raw()).revision).toBe(max);
    expect(createAutomationStore(file).list()).toEqual(store.list());
  });

  it("替换已发生但回读失败时封存旧实例，不允许从旧内存继续编辑或调度", () => {
    const store = createAutomationStore(file);
    store.save(plain);
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      rename(from, to);
      vi.spyOn(fs, "openSync").mockImplementationOnce(() => { throw new Error("private task"); });
    });
    const changed = { ...plain, name: "Updated", updatedAt: 3 };
    expect(() => store.save(changed)).toThrow(/^Could not save automations$/);
    expect(store.list()).toEqual([{ ...plain, enabled: false }]);
    expect(() => store.remove("missing")).toThrow();
    expect(() => store.save(plain)).toThrow();
    expect(createAutomationStore(file).list()).toEqual([changed]);
  });

  it("已迁出根只提供停用副本，即使迁回也不恢复旧只读实例", () => {
    const active = tracked([run("reserved", 2)]);
    write(document([active]));
    const original = raw();
    const first = createAutomationStore(file);
    const retired = { ...newAutomationOwner(), retired: true, digest: "a".repeat(64) };
    const version = writeAutomationOwner(file, readAutomationOwner(file).version, retired);
    const offline = createAutomationStore(file, startup);
    for (const store of [first, offline]) {
      expect(store.list()).toEqual([{ ...active, enabled: false }]);
      expect(() => store.remove(active.id)).toThrow();
      expect(() => store.save(plain)).toThrow();
    }
    expect(raw()).toEqual(original);
    writeAutomationOwner(file, version, { chain: retired.chain, generation: 1, retired: false });
    expect(() => offline.save(plain)).toThrow();
    expect(offline.list()[0]!.enabled).toBe(false);
    expect(createAutomationStore(file, startup).list()[0]!.history![0]!.status).toBe("interrupted");
  });

  it("写稳临时文件期间发生移交也不能发布旧根写入", () => {
    const store = createAutomationStore(file);
    store.save(plain);
    const original = raw();
    const sync = fs.fsyncSync;
    vi.spyOn(fs, "fsyncSync").mockImplementationOnce((fd) => {
      sync(fd);
      writeAutomationOwner(file, readAutomationOwner(file).version,
        { ...newAutomationOwner(), retired: true, digest: "a".repeat(64) });
    });
    expect(() => store.remove(plain.id)).toThrow();
    expect(raw()).toBe(original);
  });
});
