import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAutomationStore } from "./automationStore";

const definition = {
  id: "automation-1",
  name: "Weekly review",
  candidate: {
    trigger: { kind: "idle" as const, expression: "5m", idleForMs: 300_000 },
    actions: [{ kind: "review" as const, command: "Review pending tasks" }],
    constraints: ["ask permission"],
    reviewSummary: "Review work after idle time.",
  },
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
};

describe("automation store", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "ic-automation-"));
    file = path.join(dir, "automations.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("新仓库不共享空列表或其他目录的任务", () => {
    const first = createAutomationStore(file);
    const second = createAutomationStore(path.join(dir, "other.json"));
    first.save(definition);
    expect(second.list()).toEqual([]);
    expect(createAutomationStore(path.join(dir, "third.json")).list()).toEqual([]);
  });

  it("读取失败不向日志或调用方泄露任务内容", () => {
    writeFileSync(file, "private task", "utf8");
    expect(() => createAutomationStore(file)).toThrow(/^Could not read automations$/);
  });

  it("读取故障不能当成空列表或移动用户文件，恢复后可以重试", () => {
    mkdirSync(file);
    expect(() => createAutomationStore(file)).toThrow();
    expect(readdirSync(dir)).toEqual(["automations.json"]);
    rmdirSync(file);
    expect(createAutomationStore(file).list()).toEqual([]);
  });

  it.each(["{", '{"version":2,"definitions":[]}', JSON.stringify({ version: 1, definitions: [definition, null] })])("损坏或不受支持的文件保持原样 %s", (data) => {
    writeFileSync(file, data, "utf8");
    expect(() => createAutomationStore(file)).toThrow();
    expect(readFileSync(file, "utf8")).toBe(data);
  });

  it.each([
    { id: definition.id },
    { id: " " },
    { name: "" },
    { enabled: "false" },
    { candidate: {} },
  ])("拒绝重复或无效的任务记录 %o，原始数据可恢复", (broken) => {
    const data = JSON.stringify({ version: 1, definitions: [definition, { ...definition, id: "other", ...broken }] });
    writeFileSync(file, data, "utf8");
    expect(() => createAutomationStore(file)).toThrow();
    expect(readFileSync(file, "utf8")).toBe(data);
  });

  it("历史版本只带表达式的触发器仍可读取", () => {
    const legacy = { ...definition, candidate: { ...definition.candidate, trigger: { kind: "idle", expression: "5m" } } };
    writeFileSync(file, JSON.stringify({ version: 1, definitions: [legacy] }), "utf8");
    expect(createAutomationStore(file).list()).toEqual([legacy]);
  });

  it.each([
    { actions: [] },
    { trigger: { kind: "schedule", expression: "hourly", everyMs: 0 } },
    { trigger: { kind: "idle", expression: "5m", idleForMs: null } },
    { trigger: { kind: "schedule", expression: "hourly", idleForMs: 600 } },
  ])("非法任务不降级为历史格式，保留整份原文 %o", (patch) => {
    const bad = { ...definition, id: "broken", candidate: { ...definition.candidate, ...patch } };
    const data = JSON.stringify({ version: 1, definitions: [definition, bad] });
    writeFileSync(file, data, "utf8");
    expect(() => createAutomationStore(file)).toThrow("Could not read automations");
    expect(readFileSync(file, "utf8")).toBe(data);
  });

  it("无法保存时不改变启用状态，不新增任务或残留临时文件", () => {
    const store = createAutomationStore(file);
    store.save(definition);
    const backup = path.join(dir, "backup");
    renameSync(file, backup);
    mkdirSync(file);
    expect(() => store.save({ ...definition, enabled: false })).toThrow();
    expect(() => store.save({ ...definition, id: "extra" })).toThrow();
    expect(store.list()).toEqual([definition]);
    expect(readdirSync(dir).sort()).toEqual(["automations.json", "backup"]);
    rmdirSync(file);
    renameSync(backup, file);
    expect(createAutomationStore(file).list()).toEqual(store.list());
    store.save({ ...definition, enabled: false });
    expect(createAutomationStore(file).list()).toEqual([{ ...definition, enabled: false }]);
  });

  it("删除写入失败保留内存和磁盘状态，可重试", () => {
    const sub = path.join(dir, "jobs");
    const target = path.join(sub, "jobs.json");
    const store = createAutomationStore(target);
    store.save(definition);
    const backup = path.join(dir, "backup");
    renameSync(sub, backup);
    writeFileSync(sub, "occupied", "utf8");
    expect(() => store.remove(definition.id)).toThrow();
    expect(store.list()).toEqual([definition]);
    rmSync(sub);
    renameSync(backup, sub);
    expect(createAutomationStore(target).list()).toEqual(store.list());
    expect(store.remove(definition.id)).toBe(true);
    expect(createAutomationStore(target).list()).toEqual([]);
  });

  it("atomically persists confirmed definitions and restores them on restart", () => {
    const store = createAutomationStore(file);

    store.save(definition);

    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, definitions: [definition] });
    expect(createAutomationStore(file).list()).toEqual([definition]);
  });

  it("atomically replaces and deletes definitions across restart", () => {
    const store = createAutomationStore(file);

    store.save(definition);
    store.save({ ...definition, name: "Updated weekly review", updatedAt: 2 });
    expect(store.list()).toEqual([{ ...definition, name: "Updated weekly review", updatedAt: 2 }]);

    expect(store.remove("automation-1")).toBe(true);
    expect(store.remove("automation-1")).toBe(false);
    expect(createAutomationStore(file).list()).toEqual([]);
  });
});
