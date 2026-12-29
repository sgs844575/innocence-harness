import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createAutomationTargets } from "./automationTargets";
import { createSession, initSessionStore, archiveSession, getSession, listSessions } from "./sessions";
import type { InputTarget } from "./pendingInputContext";

let dir: string, data: string, root: string, id: string, ready: boolean, address: InputTarget;
const access = createAutomationTargets({
  dataRoot: () => data, ready: () => ready,
  resolve(sessionId) {
    if (sessionId === id) return address;
    return { taskId: "", routeId: "main", recoverable: true, workspaceRoot: getSession(sessionId)?.workspaceRoot || "" };
  },
});

beforeEach(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "automatic-target-")));
  data = path.join(dir, "data");
  root = path.join(dir, "project");
  fs.mkdirSync(root);
  initSessionStore(data);
  ready = true;
  id = createSession({ workspaceRoot: root }).id;
  address = { workspaceRoot: root, routeId: "main", recoverable: true, taskId: "" };
});
afterEach(() => fs.rmSync(dir, { force: true, recursive: true, maxRetries: 3 }));

it("既有会话必须保持同一路由、目录和会话身份", () => {
  const target = access.resolve(id);
  expect(target).toMatchObject({ sessionId: id, routeId: "main", taskId: "", sessionCreatedAt: getSession(id)?.createdAt });
  expect(access.matches(target)).toBe(true);
  ready = false;
  expect(access.matches(target)).toBe(false);
  ready = true;
  archiveSession(id, true);
  expect(access.matches(target)).toBe(false);
  archiveSession(id, false);
  address = { ...address, taskId: "task", routeId: "branch", recoverable: false };
  expect(access.matches(target)).toBe(false);
  expect(access.resolve(id).routeId).toBe("branch");
  address = { ...address, taskId: "", routeId: "main" };
  expect(() => access.resolve(id)).toThrow();
  address.recoverable = true;
  fs.renameSync(root, root + ".previous");
  fs.mkdirSync(root);
  expect(access.matches(target)).toBe(false);
  address.background = true;
  expect(() => access.resolve(id)).toThrow();
  expect(() => access.resolve(createSession({ workspaceRoot: root, aux: true }).id)).toThrow();
});

it("独立目标是新目录和可重开的独立会话，失败时只清理本次创建且仍为空的目标", () => {
  const item = access.independent("Check files");
  const location = getSession(item.sessionId)!.workspaceRoot!;
  expect(location).not.toBe(root);
  expect(fs.readdirSync(location)).toEqual([]);
  expect(getSession(item.sessionId)!.title).toBe("Check files");
  const other = access.independent("Check files");
  const otherRoot = getSession(other.sessionId)!.workspaceRoot!;
  expect(location).not.toBe(otherRoot);
  other.rollback();
  expect(getSession(other.sessionId)).toBeUndefined();
  expect(fs.existsSync(otherRoot)).toBe(false);
  fs.writeFileSync(path.join(location, "manual.txt"), "retain", "utf8");
  item.rollback();
  expect(fs.readFileSync(path.join(location, "manual.txt"), "utf8")).toBe("retain");
  expect(listSessions().map((s) => s.id)).toContain(item.sessionId);
  const before = access.resolve(item.sessionId);
  initSessionStore(data);
  expect(access.matches(before)).toBe(true);
});

it("缺工作区时不会使用其他项目，目录占用时不残留新会话", () => {
  address.workspaceRoot = "";
  expect(() => access.resolve(id)).toThrow();
  fs.writeFileSync(path.join(data, "automation-workspaces"), "occupied", "utf8");
  expect(() => access.independent("Rejected")).toThrow();
  expect(listSessions()).toHaveLength(1);
});
