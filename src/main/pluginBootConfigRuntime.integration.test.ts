// Real boot and route-loader coverage for config-invalid and optional entry
// isolation. Uses the staged distribution tree, not direct resolver calls.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentSession } from "@innocenceharness/harness-electron";
import { createMockProvider } from "@innocenceharness/provider-mock";
import { createConnectionHost } from "./connections/host";
import { createSessionComposition } from "./pluginBoot";
import { stagingBootPaths } from "./staging-paths";

const paths = stagingBootPaths();
const maybeDescribe = existsSync(paths.kernelPath) ? describe : describe.skip;
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

// 用例仅修改插件树，依赖通过目录链接共享。临时目录清理不会碰到
// 已加载的原生模块，也不会删除 staging 中的依赖。
function isolatedPlugins(prefix: string): string {
  const root = tempRoot(prefix);
  const plugins = path.join(root, "plugins");
  cpSync(paths.builtinRoot, plugins, { recursive: true });
  symlinkSync(path.join(path.dirname(paths.builtinRoot), "node_modules"), path.join(root, "node_modules"), "junction");
  return plugins;
}

// 密闭性：composePlugins 现算扫描用户根（缺省回落 ~/.innocence/plugins），
// 集成断言不得依赖开发机内容——钉死为不存在的路径（扫描结果恒空）。
const noUserPluginsRoot = path.join(tmpdir(), "ic-no-user-plugins");

function composition(log: (message: string) => void = () => {}) {
  return createSessionComposition({
    resolvePaths: () => paths,
    getWorkspaceRoot: () => undefined,
    getUserPluginRoot: () => noUserPluginsRoot,
    log: (_level, message) => log(message),
  });
}

maybeDescribe("plugin boot config and route loader", () => {
  it("project invalid skills config becomes config-invalid and leaves the session usable", async () => {
    const workspace = tempRoot("ic-invalid-project-");
    mkdirSync(path.join(workspace, ".innocence"), { recursive: true });
    writeFileSync(
      path.join(workspace, ".innocence", "plugins.yml"),
      "plugins:\n  skills:\n    config:\n      dirs: invalid\n",
      "utf8",
    );
    const host = composition();
    const boot = await host.ensureBoot();
    const inventory = await host.pluginInventory({ workspaceRoot: workspace });
    expect(inventory.find((entry) => entry.id === "skills")).toMatchObject({
      state: "config-invalid",
      via: "project",
    });
    const session = await AgentSession.create({
      scope: boot.createSessionScope(),
      spine: boot.spine,
      plugins: await host.composePlugins(workspace),
      provider: createMockProvider({ turns: [{ text: "usable" }] }),
      workspaceRoot: workspace,
      permission: { mode: "auto", decider: { ask: async () => "deny" } },
    });
    expect(session.registry.tools.has("Read")).toBe(true);
    expect(session.loaderEntries.map((entry) => entry.options.id)).not.toContain("skills");
    await session.dispose();
    await host.disposePluginBoot();
  });

  // 真实内核启动的集成用例串行 4.5–5.3s；并行 worker 负载下默认 5s 会踩线，
  // 显式放宽到 20s（与同类 staging 拷贝 + 内核装载的真实耗时对齐）。
  it("user invalid skills config disables its dependent and still builds a session", { timeout: 20_000 }, async () => {
    const home = tempRoot("ic-invalid-user-home-");
    const workspace = tempRoot("ic-invalid-user-workspace-");
    const pluginRoot = isolatedPlugins("ic-invalid-user-resources-");
    const manifestFile = path.join(pluginRoot, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as { plugins: Array<Record<string, unknown>> };
    manifest.plugins.push({ id: "dependent", dependencies: ["skills"] });
    writeFileSync(manifestFile, JSON.stringify(manifest), "utf8");
    mkdirSync(path.join(home, ".innocence"), { recursive: true });
    writeFileSync(
      path.join(home, ".innocence", "cordis.yml"),
      "plugins:\n  skills:\n    config:\n      dirs: invalid\n",
      "utf8",
    );
    const previousHome = process.env.USERPROFILE ?? process.env.HOME;
    process.env.USERPROFILE = home;
    process.env.HOME = home;
    try {
      const host = createSessionComposition({
        resolvePaths: () => ({ kernelPath: paths.kernelPath, builtinRoot: pluginRoot }),
        getWorkspaceRoot: () => undefined,
        getUserPluginRoot: () => noUserPluginsRoot,
        log: () => {},
      });
      const boot = await host.ensureBoot();
      const inventory = await host.pluginInventory({ workspaceRoot: workspace });
      expect(inventory.find((entry) => entry.id === "skills")).toMatchObject({
        state: "config-invalid",
        via: "user",
      });
      const resolved = await boot.resolveBuiltinSet({ workspaceRoot: workspace });
      expect(resolved.skipped).toContainEqual({ id: "skills", reason: "config-invalid", via: "user" });
      expect(resolved.skipped).toContainEqual({ id: "dependent", reason: "dependency-disabled", via: "user" });
      const session = await AgentSession.create({
        scope: boot.createSessionScope(),
        spine: boot.spine,
        plugins: await host.composePlugins(workspace),
        provider: createMockProvider({ turns: [{ text: "usable" }] }),
        workspaceRoot: workspace,
        permission: { mode: "auto", decider: { ask: async () => "deny" } },
      });
      expect(session.registry.tools.has("Read")).toBe(true);
      expect(session.loaderEntries.map((entry) => entry.options.id)).not.toContain("skills");
      await session.dispose();
      await host.disposePluginBoot();
    } finally {
      if (previousHome === undefined) {
        delete process.env.USERPROFILE;
        delete process.env.HOME;
      } else {
        process.env.USERPROFILE = previousHome;
        process.env.HOME = previousHome;
      }
    }
  });

  it("warns and ignores unknown or malformed groups in production resolution", async () => {
    const workspace = tempRoot("ic-group-warning-");
    mkdirSync(path.join(workspace, ".innocence"), { recursive: true });
    writeFileSync(
      path.join(workspace, ".innocence", "plugins.yml"),
      "groups:\n  basic:\n    entries:\n      - id: todo\n        name: \"\"\n  mystery:\n    entries: []\n",
      "utf8",
    );
    const warnings: string[] = [];
    const host = createSessionComposition({
      resolvePaths: () => paths,
      getWorkspaceRoot: () => undefined,
      getAllowedGroupNames: () => ["basic"],
      log: (_level, message) => warnings.push(message),
    });
    const boot = await host.ensureBoot();
    const resolved = await boot.resolveBuiltinSet({
      workspaceRoot: workspace,
      logger: (_level, message) => warnings.push(message),
    });
    expect(resolved.entries.some((entry) => entry.id === "group:basic")).toBe(false);
    expect(resolved.entries.some((entry) => entry.id === "group:mystery")).toBe(false);
    expect(warnings.join("\n")).toContain("invalid child entry");
    expect(warnings.join("\n")).toContain("unknown plugin group");
    await host.disposePluginBoot();
  });

  it("warns and ignores malformed groups in production resolution", async () => {
    const workspace = tempRoot("ic-group-warning-");
    mkdirSync(path.join(workspace, ".innocence"), { recursive: true });
    writeFileSync(
      path.join(workspace, ".innocence", "plugins.yml"),
      "groups:\n  bad/name:\n    entries: []\n  basic:\n    entries:\n      - id: todo\n        name: \"\"\n",
      "utf8",
    );
    const warnings: string[] = [];
    const host = createSessionComposition({
      resolvePaths: () => paths,
      getWorkspaceRoot: () => undefined,
      getUserPluginRoot: () => noUserPluginsRoot,
      log: (_level, message) => warnings.push(message),
    });
    await host.composePlugins(workspace);
    expect(warnings.join("\n")).toContain('plugin group "—"');
    expect(warnings.join("\n")).not.toContain("bad/name");
    expect(warnings.join("\n")).toContain("invalid child entry");
    await host.disposePluginBoot();
  });

  it("does not resolve a disabled factory child", { timeout: 20_000 }, async () => {
    const pluginRoot = isolatedPlugins("ic-disabled-group-factory-resources-");
    rmSync(path.join(pluginRoot, "skills"), { recursive: true, force: true });
    const workspace = tempRoot("ic-disabled-group-factory-workspace-");
    mkdirSync(path.join(workspace, ".innocence"), { recursive: true });
    writeFileSync(
      path.join(workspace, ".innocence", "plugins.yml"),
      "plugins:\n  skills: false\ngroups:\n  basic:\n    entries:\n      - id: skills\n        name: skills\n        disabled: true\n",
      "utf8",
    );
    const host = createSessionComposition({
      resolvePaths: () => ({ kernelPath: paths.kernelPath, builtinRoot: pluginRoot }),
      getWorkspaceRoot: () => undefined,
      getUserPluginRoot: () => noUserPluginsRoot,
      log: () => {},
    });
    await expect(host.composePlugins(workspace)).resolves.toBeTruthy();
    await host.disposePluginBoot();
  });
  it("rejects a group child declaring a factory-only builtin", async () => {
    const workspace = tempRoot("ic-factory-only-group-");
    mkdirSync(path.join(workspace, ".innocence"), { recursive: true });
    writeFileSync(
      path.join(workspace, ".innocence", "plugins.yml"),
      "groups:\n  basic:\n    entries:\n      - id: creation\n        name: creation\n",
      "utf8",
    );
    const host = composition();
    await expect(host.composePlugins(workspace)).rejects.toThrow(/factory-only/);
    await host.disposePluginBoot();
  });

  it("rejects a group child declaring the team factory-only builtin (4E)", async () => {
    // team 工厂需要宿主身份绑定的投递端口，组内声明会绕过装配直载工厂
    // 函数——与 creation/reminders/memory/hooks 同一拒绝语义。
    const workspace = tempRoot("ic-factory-only-team-");
    mkdirSync(path.join(workspace, ".innocence"), { recursive: true });
    writeFileSync(
      path.join(workspace, ".innocence", "plugins.yml"),
      "groups:\n  basic:\n    entries:\n      - id: team\n        name: team\n",
      "utf8",
    );
    const host = composition();
    await expect(host.composePlugins(workspace)).rejects.toThrow(/factory-only/);
    await host.disposePluginBoot();
  });

  it("recursively mounts nested groups and resolves deepest factory children", async () => {
    const workspace = tempRoot("ic-nested-group-project-");
    mkdirSync(path.join(workspace, ".innocence"), { recursive: true });
    writeFileSync(
      path.join(workspace, ".innocence", "plugins.yml"),
      "groups:\n  outer:\n    entries:\n      - id: middle\n        name: kernel:group\n        config:\n          id: middle\n          entries:\n            - id: inner\n              name: kernel:group\n              config:\n                id: inner\n                entries:\n                  - id: skills\n                    name: skills\n                  - id: mcp\n                    name: mcp\n",
      "utf8",
    );
    const host = composition();
    const boot = await host.ensureBoot();
    const session = await AgentSession.create({
      scope: boot.createSessionScope(),
      spine: boot.spine,
      plugins: await host.composePlugins(workspace),
      provider: createMockProvider({ turns: [{ text: "nested" }] }),
      workspaceRoot: workspace,
      permission: { mode: "auto", decider: { ask: async () => "deny" } },
    });
    const group = session.loaderEntries.find((entry) => entry.options.id === "group:outer");
    expect(group?.subtree?.resolve("middle:inner:skills").id).toBe("group:outer:middle:inner:skills");
    expect(group?.subtree?.resolve("middle:inner:mcp").id).toBe("group:outer:middle:inner:mcp");
    await session.dispose();
    await host.disposePluginBoot();
  });

  it("rethrows transactional group failures instead of isolating them", { timeout: 20_000 }, async () => {
    const pluginRoot = isolatedPlugins("ic-group-failure-resources-");
    const manifestFile = path.join(pluginRoot, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as { plugins: Array<Record<string, unknown>> };
    manifest.plugins.push({ id: "missing", dependencies: [] });
    writeFileSync(manifestFile, JSON.stringify(manifest), "utf8");
    const workspace = tempRoot("ic-group-failure-workspace-");
    mkdirSync(path.join(workspace, ".innocence"), { recursive: true });
    writeFileSync(
      path.join(workspace, ".innocence", "plugins.yml"),
      "groups:\n  broken:\n    entries:\n      - id: missing\n        name: missing\n",
      "utf8",
    );
    const host = createSessionComposition({
      resolvePaths: () => ({ kernelPath: paths.kernelPath, builtinRoot: pluginRoot }),
      getWorkspaceRoot: () => undefined,
      getUserPluginRoot: () => noUserPluginsRoot,
      log: () => {},
    });
    const boot = await host.ensureBoot();
    await expect(AgentSession.create({
      scope: boot.createSessionScope(),
      spine: boot.spine,
      plugins: await host.composePlugins(workspace),
      provider: createMockProvider({ turns: [{ text: "unreachable" }] }),
      workspaceRoot: workspace,
      permission: { mode: "auto", decider: { ask: async () => "deny" } },
    })).rejects.toThrow(/missing|broken/);
    await host.disposePluginBoot();
  });
  it("mounts route loader entries and isolates apply and import failures", { timeout: 20_000 }, async () => {
    const pluginRoot = isolatedPlugins("ic-route-loader-resources-");
    const manifestFile = path.join(pluginRoot, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as { plugins: Array<Record<string, unknown>> };
    manifest.plugins.push({ id: "failing", dependencies: [] }, { id: "missing", dependencies: [] });
    writeFileSync(manifestFile, JSON.stringify(manifest), "utf8");
    const failingDir = path.join(pluginRoot, "failing", "dist");
    mkdirSync(failingDir, { recursive: true });
    writeFileSync(
      path.join(failingDir, "index.js"),
      "export default { name: 'failing', apply() { throw new Error('fixture failure'); } };\n",
      "utf8",
    );
    const logs: string[] = [];
    const host = createSessionComposition({
      resolvePaths: () => ({ kernelPath: paths.kernelPath, builtinRoot: pluginRoot }),
      getWorkspaceRoot: () => undefined,
      getUserPluginRoot: () => noUserPluginsRoot,
      log: (_level, message) => logs.push(message),
    });
    const boot = await host.ensureBoot();
    const workspace = tempRoot("ic-route-loader-workspace-");
    const session = await AgentSession.create({
      scope: boot.createSessionScope(),
      spine: boot.spine,
      plugins: await host.composePlugins(workspace),
      provider: createMockProvider({ turns: [{ text: "ok" }] }),
      workspaceRoot: workspace,
      permission: { mode: "auto", decider: { ask: async () => "deny" } },
      logger: (_level, message) => logs.push(message),
    });
    expect(session.registry.tools.has("Read")).toBe(true);
    expect(session.loaderEntries.map((entry) => entry.options.id)).toEqual(
      expect.arrayContaining(["fs", "shell", "todo", "failing", "missing"]),
    );
    expect(logs.join("\n")).toContain("failing");
    expect(logs.join("\n")).toContain("missing");
    await session.dispose();
    await host.disposePluginBoot();
  });
});

if (!existsSync(paths.kernelPath)) {
  it.skip("staging tree not found — build staging artifacts before running route loader integration", () => {});
}

maybeDescribe("嵌套连接身份", () => {
  it("同一父组的两个子组即使配置名和服务名都相同，也独立保留来源", async () => {
    const workspace = tempRoot("nested-group-");
    const data = path.join(workspace, ".innocence");
    mkdirSync(data);
    const entries = ["left", "right"].map(id => ({ id, name: "kernel:group", config: {
      id: "common", entries: [
        { id: "mcp", name: "mcp", config: { servers: { sample: { command: "unused", disabled: true } } } },
      ],
    } }));
    writeFileSync(path.join(data, "plugins.yml"), JSON.stringify({ groups: { pair: { entries } } }), "utf8");
    const host = createSessionComposition({
      resolvePaths: () => paths, getWorkspaceRoot: () => workspace,
      getMemoryUserRoot: () => workspace, getUserPluginRoot: () => noUserPluginsRoot, log: () => {},
    });
    const boot = await host.ensureBoot();
    const connections = createConnectionHost({
      session: id => ({ id, createdAt: 1, title: "pair", workspaceRoot: workspace }),
      pending: () => [], changed: () => {},
      interaction: { authorize: async () => ({ status: "none" }), elicit: async () => ({ action: "cancel" }) },
    });
    const owner = { sessionId: "chat", routeId: "main", workspaceRoot: workspace, permission: "ask" };
    let session: AgentSession | undefined;
    try {
      session = await AgentSession.create({
        scope: boot.createSessionScope(), spine: boot.spine, workspaceRoot: workspace,
        plugins: await host.composePlugins(workspace, undefined, undefined, owner, { connections: connections.factory(owner) }),
        provider: createMockProvider({ turns: [{ text: "nested" }] }),
        permission: { mode: "auto", decider: { ask: async () => "deny" } },
      });
      const rows = connections.list("chat").rows.filter(r => r.source === "group");
      expect(rows.map(r => r.name)).toEqual(["sample", "sample"]);
      expect(rows.map(r => r.reason)).toEqual(["disabled", "disabled"]);
      expect(new Set(rows.map(r => r.group)).size).toBe(2);
    } finally {
      await session?.dispose();
      await connections.dispose();
      await host.disposePluginBoot();
    }
  });
});
