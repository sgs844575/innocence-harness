import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApprovalPlanner } from "./approvalPlanner";
import type { BuiltinSetResolution, PluginBoot } from "./compose";
import type { ApprovalDraft } from "../pendingInputStore";
import { stagingBootPaths } from "../staging-paths";
import { createSessionComposition } from "./sessionComposition";

let dir: string;
const record = { sessionId: "session", turnId: "turn", workspaceRoot: "work", tool: "Edit" } as ApprovalDraft;
const trusted = {};
const planFileChange = vi.fn();

beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "approval-module-")); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }); });

function setup(overrides: Partial<BuiltinSetResolution> = {}, tool: unknown = trusted) {
  const recorded = vi.fn(async (_id: string, _turn: string, _name: string, matches: (item: unknown) => boolean) => matches(tool));
  const builtinModule = vi.fn(async () => ({
    isFileChangeTool: (name: string, item: unknown) => name === "Edit" && item === trusted, planFileChange,
  }));
  const resolveBuiltinSet = vi.fn(async () => ({
    active: ["fs", "hooks"], entries: [], skipped: [], warnings: [], ...overrides,
  }));
  const boot = { userRoot: path.join(dir, "plugins"), builtinModule, resolveBuiltinSet } as unknown as PluginBoot;
  const planner = createApprovalPlanner({ boot: async () => boot, toggles: () => undefined, recorded });
  return { planner, boot, recorded, builtinModule, resolveBuiltinSet };
}

it("捕获时等待真实回合并验证工具对象，冷启动仅取内置规划器", async () => {
  const { planner, recorded, builtinModule, resolveBuiltinSet } = setup();
  expect(await planner(record, true)).toBe(planFileChange);
  expect(recorded).toHaveBeenCalledWith("session", "turn", "Edit", expect.any(Function));
  expect(await planner(record, false)).toBe(planFileChange);
  expect(recorded).toHaveBeenCalledTimes(1);
  expect(builtinModule).toHaveBeenCalledWith("fs");
  expect(resolveBuiltinSet).toHaveBeenCalledWith(expect.objectContaining({ workspaceRoot: "work" }));
  expect(await setup({}, {}).planner(record, true)).toBeNull();
  expect(await planner({ ...record, tool: "Read" }, false)).toBeNull();
});

it.each([
  { active: ["hooks"] },
  { active: ["fs", "group:local"] },
  { hooks: [{ event: "preToolCall", command: "guard" }] },
  { hooks: [{ event: "preToolCall" }] },
  { warnings: ["unresolved policy"] },
])("禁用、分组、不可重现的策略或无效声明禁止核对 %j", async (config) => {
  const { planner, builtinModule } = setup(config);
  expect(await planner(record, false)).toBeNull();
  expect(builtinModule).not.toHaveBeenCalled();
});

it("不执行同名覆盖和用户扩展，也不根据目录读取失败猜测内置来源", async () => {
  const { planner, boot, builtinModule } = setup();
  const folder = path.join(boot.userRoot, "fs", "dist");
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, "index.js"), "", "utf8");
  expect(await planner(record, false)).toBeNull();
  expect(builtinModule).not.toHaveBeenCalled();
  const other = setup({ active: ["fs", "extra"] });
  await fs.rename(path.join(boot.userRoot, "fs"), path.join(boot.userRoot, "extra"));
  await fs.writeFile(path.join(boot.userRoot, "extra", "package.json"), "{}", "utf8");
  expect(await other.planner(record, true)).toBeNull();
  expect(other.builtinModule).not.toHaveBeenCalled();
  await fs.rename(boot.userRoot, path.join(dir, "renamed"));
  await fs.writeFile(boot.userRoot, "", "utf8");
  expect(await planner(record, false)).toBeNull();
  expect(builtinModule).not.toHaveBeenCalled();
});

it("缺失部署入口或载入失败时保留只读", async () => {
  const { planner, boot } = setup();
  boot.builtinModule = async () => { throw new Error("missing"); };
  expect(await planner(record, false)).toBeNull();
  delete boot.builtinModule;
  expect(await planner(record, false)).toBeNull();
});

it.runIf(existsSync(stagingBootPaths().kernelPath))("原会话装配了前置约束，随后清空磁盘配置也不允许恢复其工具", async () => {
  const root = path.join(dir, "work");
  const project = path.join(root, ".innocence");
  const file = path.join(project, "plugins.yml");
  await fs.mkdir(project, { recursive: true });
  const host = createSessionComposition({
    resolvePaths: stagingBootPaths, getWorkspaceRoot: () => root, getUserPluginRoot: () => path.join(dir, "plugins"),
    enableHmrWatcher: false, log: () => {},
  });
  const mount = async () => {
    const plugins = await host.composePlugins(root, { hooks: true });
    const entry = plugins.find((plugin) => plugin.name === "fs");
    if (!entry || !("plugin" in entry) || !entry.plugin) throw new Error("Missing file tool factory");
    let write: unknown;
    const dispose = await entry.plugin.apply({
      tools: { register(tool: { name: string }) { if (tool.name === "Write") write = tool; } },
    } as never);
    return { write, dispose };
  };
  try {
    await fs.writeFile(file, "hooks:\n  - event: preToolCall\n    command: guard\n    match: Write\n", "utf8");
    const original = await mount();
    await fs.writeFile(file, "hooks: []\n", "utf8");
    const clean = await mount();
    const probe = (tool: unknown) => createApprovalPlanner({
      boot: host.ensureBoot, toggles: () => ({ hooks: true }), recorded: async (_id, _turn, _name, matches) => matches(tool),
    })({ ...record, tool: "Write", workspaceRoot: root }, true);
    try {
      expect(await probe(clean.write)).toBeTypeOf("function");
      expect(await probe(original.write)).toBeNull();
    } finally {
      if (typeof clean.dispose === "function") await clean.dispose();
      if (typeof original.dispose === "function") await original.dispose();
    }
  } finally {
    await host.disposePluginBoot();
  }
}, 30_000);
