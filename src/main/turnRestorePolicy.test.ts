import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { staticSpineSuite } from "@innocenceharness/harness-electron";
import type { PermissionMode, PolicyRule } from "@innocenceharness/harness-permissions";
import type { StoredTurnReview } from "@innocenceharness/task-workspace";
import { createTurnRestorePolicy } from "./turnRestorePolicy";

let root: string;
let record: StoredTurnReview;
let mode: PermissionMode;
let rules: PolicyRule[];
const files = ["a.txt", "b.txt"];
const permit = createTurnRestorePolicy({
  permissions: async () => staticSpineSuite().permissions, rules: () => rules, mode: () => mode,
});
const configure = (deny: string[]) => fs.writeFile(path.join(root, ".innocence/config.json"),
  JSON.stringify({ permissions: { deny, allow: ["Write", "Edit"] } }));

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "turn-restore-rules-"));
  await fs.mkdir(path.join(root, ".innocence"));
  await configure([]);
  mode = "ask";
  rules = [];
  record = {
    sessionId: "session", turnId: "turn", routeId: "main", workspaceRoot: root,
    version: "v1", issues: [], files: files.map((p) => ({
      path: p, beforeHash: "1".repeat(64), afterHash: "2".repeat(64), sources: ["edit"],
    })),
  };
});
afterEach(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));

it.each(["ask", "full", "auto"] as const)("即使有允许规则也必须经过本次审批，批准时重新加载拒绝规则 %s", async (value) => {
  mode = value;
  rules.push({ name: "existing", match: () => "allow" });
  expect(await permit(record, files, "preview")).toBe(true);
  for (const tool of ["Write", "Edit", "Read"]) {
    await configure([tool + "(b.txt)"]);
    expect(await permit(record, files, "approve")).toBe(false);
    expect(await permit(record, ["a.txt"], "approve")).toBe(true);
    expect(await permit(record, ["b.txt"], "read")).toBe(tool !== "Read");
  }
  await configure([]);
  expect(await permit(record, files, "approve")).toBe(true);
});

it("计划模式阻止写入，扩展的拒绝规则也不能被允许规则覆盖", async () => {
  mode = "plan";
  expect(await permit(record, files, "read")).toBe(true);
  expect(await permit(record, files, "preview")).toBe(false);
  expect(await permit(record, files, "approve")).toBe(false);
  mode = "full";
  rules.push({ name: "deny", match: ({ toolName }) => toolName === "Edit" ? "deny" : "skip" });
  expect(await permit(record, files, "approve")).toBe(false);
});

it("不明目标、目录链接、规则损坏和过期模式都拒绝", async () => {
  expect(await permit(record, [], "approve")).toBe(false);
  expect(await permit(record, ["other"], "approve")).toBe(false);
  await fs.symlink(path.join(root, ".innocence"), path.join(root, "a.txt"), "junction");
  expect(await permit(record, files, "approve")).toBe(false);
  await fs.unlink(path.join(root, "a.txt"));
  rules.push({ name: "changed", match: () => { mode = "plan"; return "skip"; } });
  expect(await permit(record, files, "approve")).toBe(false);
  mode = "ask";
  rules = [];
  await fs.writeFile(path.join(root, ".innocence/config.json"), "{");
  expect(await permit(record, files, "approve")).toBe(false);
});
