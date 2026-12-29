import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { copyAppDataEntries } from "./dataRoot";
import { createAutomationStore } from "./automationStore";
import { planAutomationMigration } from "./automationMigration";
import { automationOwned } from "./automationOwnership";

vi.mock("electron", () => ({ app: {} }));

const definition = {
  id: "one", enabled: true, name: "Task", createdAt: 1, updatedAt: 2, targetSessionId: "original",
  candidate: { trigger: { kind: "schedule" as const, expression: "hourly", everyMs: 3_600_000 },
    actions: [{ kind: "review" as const, command: "Check files." }], constraints: [], reviewSummary: "Review" },
  maxRuns: 1, runCount: 0,
};
const name = (root: string) => path.join(root, "automations.json");
const open = (root: string) => createAutomationStore(name(root));
const memo = (root: string) => path.join(root, "sessions.json");
let dir: string, a: string, b: string, c: string;
beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "automation-transfer-")));
  [a, b, c] = ["one", "two", "three"].map((value) => path.join(dir, value));
  open(a).save(definition);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

it("旧根回落不再拥有自动运行权，不能反向覆盖新次数或新转录", async () => {
  const previous = open(a);
  await copyAppDataEntries(a, b);
  expect(open(b).list()).toEqual([definition]);
  expect(previous.list()[0]!.enabled).toBe(false);
  expect(() => previous.save(definition)).toThrow();
  expect(open(a).list()[0]!.enabled).toBe(false);
  open(b).save({ ...definition, runCount: 1 });
  fs.writeFileSync(memo(a), "old", "utf8");
  fs.writeFileSync(memo(b), "new", "utf8");
  await expect(copyAppDataEntries(a, b)).rejects.toThrow();
  expect(fs.readFileSync(memo(b), "utf8")).toBe("new");
  expect(open(b).list()[0]!.runCount).toBe(1);
  await copyAppDataEntries(b, c);
  await copyAppDataEntries(c, a);
  expect(open(a).list()[0]).toEqual({ ...definition, runCount: 1 });
  expect(previous.list()[0]!.enabled).toBe(false);
  expect(open(c).list()[0]!.enabled).toBe(false);
  expect(open(b).list()[0]!.enabled).toBe(false);
  expect(fs.readFileSync(memo(a), "utf8")).toBe("new");
});

it("指针提交失败回滚新目标和旧目标，源实例仍可重试", async () => {
  const store = open(a);
  const reject = () => {
    expect(automationOwned(name(a))).toBe(false);
    expect(automationOwned(name(b))).toBe(true);
    throw new Error("pointer");
  };
  await expect(copyAppDataEntries(a, b, reject)).rejects.toThrow();
  expect(open(b).list()).toEqual([]);
  expect(automationOwned(name(a))).toBe(true);
  store.save({ ...definition, runCount: 1 });
  await copyAppDataEntries(a, b);
  const current = open(b);
  current.save({ ...definition, runCount: 1, maxRuns: 2, updatedAt: 5 });
  await expect(copyAppDataEntries(b, a, () => { throw new Error("pointer"); })).rejects.toThrow();
  expect(open(a).list()[0]).toMatchObject({ enabled: false, runCount: 1, maxRuns: 1 });
  expect(current.list()[0]).toMatchObject({ enabled: true, runCount: 1, maxRuns: 2 });
  await copyAppDataEntries(b, a);
  expect(open(a).list()[0]!.maxRuns).toBe(2);
});

it("同名独立有效文档、交接后手改或复制时更新均不覆盖", async () => {
  open(b).save({ ...definition, id: "other" });
  await expect(copyAppDataEntries(a, b)).rejects.toThrow();
  expect(open(b).list()[0]!.id).toBe("other");
  const transfer = planAutomationMigration(a, c);
  open(a).save({ ...definition, runCount: 1 });
  expect(() => transfer()).toThrow();
  expect(open(a).list()[0]!.runCount).toBe(1);
  await copyAppDataEntries(a, c);
  const replaced = fs.readFileSync(name(a), "utf8") + " ";
  fs.writeFileSync(name(a), replaced, "utf8");
  await expect(copyAppDataEntries(c, a)).rejects.toThrow();
  expect(fs.readFileSync(name(a), "utf8")).toBe(replaced);
  expect(automationOwned(name(c))).toBe(true);
});

it("损坏归属和原始文档不向应用回传内容或路径", async () => {
  for (const path of [name(a), name(a) + ".ownership"]) {
    const old = fs.readFileSync(name(a), "utf8");
    fs.writeFileSync(path, "sensitive private document", "utf8");
    await expect(copyAppDataEntries(a, b)).rejects.toThrow(/^Automation transfer unavailable$/);
    fs.writeFileSync(name(a), old, "utf8");
  }
});
