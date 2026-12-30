import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PermissionEngine,
  resourceGrantKey,
  type PolicyRule,
  type ProjectPermissionConfig,
} from "@innocenceharness/harness-permissions";
import {
  AgentSession,
  PluginRegistry,
  staticSpineSuite,
  type HarnessPlugin,
} from "@innocenceharness/harness-electron";
import * as mcpConfiguration from "./mcpConfiguration";
import * as permissions from "@innocenceharness/harness-permissions";
import { createPluginBoot, type PluginBoot } from "./compose";
import { projectRulesPlugin, publishProjectRules } from "./projectRules";
import { createSessionComposition } from "./sessionComposition";

vi.mock("./compose", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./compose")>();
  return { ...actual, createPluginBoot: vi.fn() };
});

const roots: string[] = [];
const sessions: AgentSession[] = [];
const registries: PluginRegistry[] = [];

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((session) => session.dispose()));
  await Promise.all(registries.splice(0).map((registry) => registry.dispose()));
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function tempRoot(label: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `project-rules-${label}-`));
  roots.push(root);
  return root;
}

async function writeConfig(root: string, config: unknown): Promise<void> {
  await fs.mkdir(path.join(root, ".innocence"), { recursive: true });
  await fs.writeFile(path.join(root, ".innocence", "config.json"), JSON.stringify(config), "utf8");
}

interface MountedSession {
  registry: PluginRegistry;
  plugin: HarnessPlugin;
}

async function mountSession(
  plugin: HarnessPlugin,
  otherRules: PolicyRule[] = [],
): Promise<MountedSession> {
  const registry = new PluginRegistry();
  registries.push(registry);
  await registry.load([
    {
      name: "other-plugin-policy",
      activate(ctx) {
        for (const rule of otherRules) ctx.registerPolicyRule(rule);
      },
    },
    plugin,
  ]);
  return { registry, plugin };
}

async function createKernelSession(root: string): Promise<AgentSession> {
  const session = await AgentSession.create({
    allowStaticSpine: true,
    spine: staticSpineSuite(),
    workspaceRoot: root,
    plugins: [projectRulesPlugin(root)],
    provider: { id: "fixture", async *chat() {} },
    permission: { mode: "ask", decider: { ask: async () => "deny" } },
  });
  sessions.push(session);
  return session;
}

function policyRule(name: string, vote: PolicyRule["match"]): PolicyRule {
  return { name, match: vote };
}

function pluginAllow(name: string): PolicyRule {
  return policyRule(`plugin-allow:${name}`, (call) =>
    call.args.path === name ? "allow" : "skip",
  );
}

function request(args: Record<string, unknown>) {
  return {
    toolName: "Read",
    resource: { action: "read" as const, kind: "path" as const, scope: String(args.path ?? "") },
    args,
  };
}

const read = { readOnly: true, sideEffect: "none" as const };
const originalConfig: ProjectPermissionConfig = {
  allow: ["Read(original.md)"],
  deny: ["Read(blocked.md)"],
};

function engineFor(): PermissionEngine {
  return new PermissionEngine({ mode: "ask", decider: { ask: async () => "deny" } });
}

function engineWithRules(session: MountedSession): PermissionEngine {
  const engine = engineFor();
  engine.addRules(session.registry.policyRules);
  return engine;
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** AC-12：项目规则原地替换，其他策略、会话授权与根目录互不影响。 */
describe("projectRulesPlugin live publication", () => {
  it("keeps the plugin name and registers one stable deny-first wrapper with source project", async () => {
    const root = await tempRoot("initial");
    await writeConfig(root, { permissions: originalConfig });
    const session = await mountSession(projectRulesPlugin(root));

    expect(session.plugin.name).toBe("project-permission-rules");
    expect(session.registry.policyRules.map((rule) => rule.name)).toEqual(["project-permission-rules"]);
    const wrapper = session.registry.policyRules[0]!;
    expect("source" in wrapper && wrapper.source).toBe("project");
    expect(wrapper.match(request({ path: "blocked.md" }))).toBe("deny");
    expect(wrapper.match(request({ path: "original.md" }))).toBe("allow");
    expect(wrapper.match(request({ path: "other.md" }))).toBe("skip");
  });

  it("replaces every active workspace session's project rules on the very next decision", async () => {
    const root = await tempRoot("live");
    await writeConfig(root, { permissions: originalConfig });
    const first = await mountSession(projectRulesPlugin(root));
    const second = await mountSession(projectRulesPlugin(root));
    const withPluginPolicy = await mountSession(projectRulesPlugin(root), [pluginAllow("plugin.md")]);

    expect((await engineWithRules(first).resolve(request({ path: "original.md" }), read)).via).toBe(
      "allowRule",
    );
    expect((await engineWithRules(second).resolve(request({ path: "original.md" }), read)).via).toBe(
      "allowRule",
    );

    publishProjectRules(root, { allow: ["Read(replacement.md)"], deny: ["Read(blocked.md)"] });

    for (const session of [first, second]) {
      const engine = engineWithRules(session);
      expect((await engine.resolve(request({ path: "replacement.md" }), read)).via).toBe("allowRule");
      expect((await engine.resolve(request({ path: "original.md" }), read)).via).toBe("ask");
      expect((await engine.resolve(request({ path: "blocked.md" }), read)).via).toBe("denyRule");
      expect(session.registry.policyRules.map((rule) => rule.name)).toEqual(["project-permission-rules"]);
    }

    const pluginEngine = engineWithRules(withPluginPolicy);
    expect((await pluginEngine.resolve(request({ path: "original.md" }), read)).via).toBe("ask");
    expect((await pluginEngine.resolve(request({ path: "replacement.md" }), read)).via).toBe("allowRule");
    expect((await pluginEngine.resolve(request({ path: "plugin.md" }), read)).via).toBe("allowRule");
    expect(withPluginPolicy.registry.policyRules.map((rule) => rule.name)).toEqual([
      "plugin-allow:plugin.md",
      "project-permission-rules",
    ]);
  });

  it("restores ask after revocation and keeps a session grant independent of project rules", async () => {
    const root = await tempRoot("revoke");
    await writeConfig(root, { permissions: { allow: ["Read(original.md)"] } });
    const session = await mountSession(projectRulesPlugin(root));
    const engine = engineWithRules(session);
    const sessionOnly = request({ path: "session-only.md" });

    expect((await engine.resolve(sessionOnly, read)).via).toBe("ask");
    // Seed through the engine's public grant API; publication must not rebuild it.
    engine.grantSession(resourceGrantKey(sessionOnly.toolName, sessionOnly.resource));
    publishProjectRules(root, { allow: ["Read(replacement.md)"] });
    expect((await engine.resolve(request({ path: "original.md" }), read)).via).toBe("ask");
    expect((await engine.resolve(sessionOnly, read)).via).toBe("sessionGrant");

    publishProjectRules(root, {});
    expect((await engine.resolve(request({ path: "replacement.md" }), read)).via).toBe("ask");
    expect((await engine.resolve(sessionOnly, read)).via).toBe("sessionGrant");
    expect(session.registry.policyRules.map((rule) => rule.name)).toEqual(["project-permission-rules"]);
  });

  it("ignores duplicate activation of one plugin and unsubscribes only on disposal", async () => {
    const root = await tempRoot("duplicate-activation");
    await writeConfig(root, { permissions: originalConfig });
    const registry = new PluginRegistry();
    registries.push(registry);
    const plugin = projectRulesPlugin(root);
    await registry.load([plugin]);
    await registry.load([plugin]);

    expect(registry.policyRules).toHaveLength(1);
    await registry.dispose();
    publishProjectRules(root, { allow: ["Read(after-dispose.md)"] });
    expect(registry.policyRules).toHaveLength(1);
  });

  it("canonicalizes aliases and keeps unrelated workspace roots isolated", async () => {
    const realRoot = await tempRoot("canonical");
    const otherRoot = await tempRoot("other");
    await writeConfig(realRoot, { permissions: originalConfig });
    await writeConfig(otherRoot, { permissions: { allow: ["Read(other.md)"] } });
    const aliasRoot = path.join(await tempRoot("alias-parent"), "workspace-alias");
    try {
      await fs.symlink(realRoot, aliasRoot, "junction");
    } catch (error) {
      if (process.platform !== "win32") throw error;
      await fs.symlink(realRoot, aliasRoot, "dir");
    }

    const canonical = await mountSession(projectRulesPlugin(realRoot));
    const alias = await mountSession(projectRulesPlugin(aliasRoot));
    const other = await mountSession(projectRulesPlugin(otherRoot));
    expect(canonical.registry.policyRules).toHaveLength(1);
    expect(alias.registry.policyRules).toHaveLength(1);

    publishProjectRules(aliasRoot, { allow: ["Read(alias-update.md)"] });

    for (const session of [canonical, alias]) {
      const engine = engineWithRules(session);
      expect((await engine.resolve(request({ path: "alias-update.md" }), read)).via).toBe("allowRule");
      expect((await engine.resolve(request({ path: "original.md" }), read)).via).toBe("ask");
    }
    const otherEngine = engineWithRules(other);
    expect((await otherEngine.resolve(request({ path: "other.md" }), read)).via).toBe("allowRule");
    expect((await otherEngine.resolve(request({ path: "alias-update.md" }), read)).via).toBe("ask");
  });

  it("uses fresh disk state for a session built after publication", async () => {
    const root = await tempRoot("new-session");
    await writeConfig(root, { permissions: originalConfig });
    const first = await mountSession(projectRulesPlugin(root));
    const nextConfig = { allow: ["Read(next.md)"] };
    await writeConfig(root, { permissions: nextConfig });
    const second = await mountSession(projectRulesPlugin(root));

    expect((await engineWithRules(first).resolve(request({ path: "original.md" }), read)).via).toBe(
      "allowRule",
    );
    expect((await engineWithRules(second).resolve(request({ path: "next.md" }), read)).via).toBe(
      "allowRule",
    );
  });

  it("rechecks after asynchronous activation so publication cannot leave a stale in-flight session", async () => {
    const root = await tempRoot("in-flight");
    await writeConfig(root, { permissions: originalConfig });
    const gate = deferred<void>();
    const started = deferred<void>();
    const load = vi.spyOn(permissions, "loadInnocenceConfig").mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      return { permissions: originalConfig };
    });
    const plugin = projectRulesPlugin(root);
    const registry = new PluginRegistry();
    registries.push(registry);
    const activation = registry.load([plugin]);
    await started.promise;

    publishProjectRules(root, { allow: ["Read(published.md)"] });
    gate.resolve();
    await activation;

    expect(load).toHaveBeenCalled();
    const engine = engineWithRules({ registry, plugin });
    expect((await engine.resolve(request({ path: "published.md" }), read)).via).toBe("allowRule");
    expect((await engine.resolve(request({ path: "original.md" }), read)).via).toBe("ask");
    expect(registry.policyRules.map((rule) => rule.name)).toEqual(["project-permission-rules"]);
  });

  it("keeps valid denials and reports malformed path globs during startup", async () => {
    const root = await tempRoot("invalid-startup-rule");
    await writeConfig(root, {
      permissions: {
        deny: ["Read(blocked.md)", "Read(docs/{broken.md)"],
        allow: ["Read(original.md)", "Read(docs/{broken-allow.md)"],
      },
    });
    const registry = new PluginRegistry();
    registries.push(registry);
    const logs: unknown[] = [];
    const rules = projectRulesPlugin(root);
    const plugin: HarnessPlugin = {
      ...rules,
      activate(ctx) {
        ctx.log = (level, message, data) => logs.push({ level, message, data });
        return rules.activate(ctx);
      },
    };
    await registry.load([plugin]);
    const engine = engineWithRules({ registry, plugin });

    expect((await engine.resolve(request({ path: "blocked.md" }), read)).via).toBe("denyRule");
    expect((await engine.resolve(request({ path: "original.md" }), read)).via).toBe("ask");
    expect(logs.filter((entry) => (entry as { level: string }).level === "error")).toHaveLength(2);
    expect(JSON.stringify(logs)).not.toContain("broken");
    expect(JSON.stringify(logs)).not.toContain("original.md");
    await registry.dispose();
  });

  it.each([
    { deny: ["Read(blocked.md)", "Read(broken"], allow: ["Read(original.md)"] },
    { deny: ["Read(blocked.md)"], allow: { rule: "Read(original.md)" } },
  ])("keeps valid denials without granting from an invalid configuration %j", async (permissions) => {
    const root = await tempRoot("invalid-rules");
    await writeConfig(root, { permissions });
    const engine = engineWithRules(await mountSession(projectRulesPlugin(root)));
    expect((await engine.resolve(request({ path: "blocked.md" }), read)).via).toBe("denyRule");
    expect((await engine.resolve(request({ path: "original.md" }), read)).via).toBe("ask");
  });

  it("does not publish malformed snapshots to active sessions", async () => {
    const root = await tempRoot("invalid-publication");
    await writeConfig(root, { permissions: originalConfig });
    const session = await mountSession(projectRulesPlugin(root));

    expect(() => publishProjectRules(root, { allow: ["Read(unterminated.md"] })).toThrow();
    const engine = engineWithRules(session);
    expect((await engine.resolve(request({ path: "original.md" }), read)).via).toBe("allowRule");
    expect(session.registry.policyRules.map((rule) => rule.name)).toEqual(["project-permission-rules"]);
  });

  it("keeps project deny ahead of an overlapping project allow and preserves plugin policies", async () => {
    const root = await tempRoot("deny-priority");
    await writeConfig(root, {
      permissions: { allow: ["Read(overlap.md)"], deny: ["Read(overlap.md)"] },
    });
    const session = await mountSession(projectRulesPlugin(root), [pluginAllow("overlap.md")]);
    const engine = engineWithRules(session);

    expect((await engine.resolve(request({ path: "overlap.md" }), read)).via).toBe("denyRule");
    expect((await engine.resolve(request({ path: "plugin-only.md" }), read)).via).toBe("ask");
    engine.grantSession(resourceGrantKey("Read", { action: "read", kind: "path", scope: "grant-only.md" }));
    publishProjectRules(root, { allow: ["Read(overlap.md)"], deny: [] });
    expect((await engine.resolve(request({ path: "overlap.md" }), read)).via).toBe("allowRule");
    expect((await engine.resolve(request({ path: "grant-only.md" }), read)).via).toBe("sessionGrant");
  });

  it("unsubscribes when wrapper registration fails without disturbing another session", async () => {
    const root = await tempRoot("registration-failure");
    await writeConfig(root, { permissions: originalConfig });
    const active = await mountSession(projectRulesPlugin(root));
    const activeEngine = engineWithRules(active);
    const plugin = projectRulesPlugin(root);
    const registerPolicyRule = vi.fn((_rule: PolicyRule) => {
      throw new Error("registration failed");
    });

    await expect(plugin.activate({
      registerTool: vi.fn(),
      registerProvider: vi.fn(),
      registerSkill: vi.fn(),
      registerPolicyRule,
      registerMessageProcessor: vi.fn(),
      registerToolMiddleware: vi.fn(),
      log: vi.fn(),
    })).rejects.toThrow("registration failed");
    expect(registerPolicyRule).toHaveBeenCalledTimes(1);
    const failedWrapper = registerPolicyRule.mock.calls[0]![0] as PolicyRule;

    // 不先 dispose：失败路径自身必须已经退订，不能借事后的销毁掩盖泄漏。
    publishProjectRules(root, { allow: ["Read(after-failed-registration.md)"] });
    expect((await activeEngine.resolve(request({ path: "original.md" }), read)).via).toBe("ask");
    expect((await activeEngine.resolve(request({ path: "after-failed-registration.md" }), read)).via).toBe(
      "allowRule",
    );
    expect(failedWrapper.match(request({ path: "after-failed-registration.md" }))).toBe("skip");
    const next = await mountSession(projectRulesPlugin(root));
    expect((await engineWithRules(next).resolve(request({ path: "original.md" }), read)).via).toBe(
      "allowRule",
    );
    await plugin.dispose?.();
  });

  it("disposes project and plugin subscriptions in reverse activation order", async () => {
    const root = await tempRoot("dispose-order");
    await writeConfig(root, { permissions: originalConfig });
    const events: string[] = [];
    const registry = new PluginRegistry();
    registries.push(registry);
    const project = projectRulesPlugin(root);
    const originalDispose = project.dispose!.bind(project);
    project.dispose = async () => {
      events.push("project");
      await originalDispose();
    };
    await registry.load([
      {
        name: "earlier-plugin",
        activate(ctx) { ctx.registerPolicyRule(pluginAllow("plugin-policy.md")); },
        dispose() { events.push("earlier-plugin"); },
      },
      project,
      {
        name: "later-plugin",
        activate(ctx) { ctx.registerPolicyRule(pluginAllow("later-policy.md")); },
        dispose() { events.push("later-plugin"); },
      },
    ]);
    const engine = engineWithRules({ registry, plugin: project });
    expect((await engine.resolve(request({ path: "plugin-policy.md" }), read)).via).toBe("allowRule");
    expect((await engine.resolve(request({ path: "later-policy.md" }), read)).via).toBe("allowRule");
    await registry.dispose();

    expect(events).toEqual(["later-plugin", "project", "earlier-plugin"]);
    publishProjectRules(root, { allow: ["Read(after-ordered-disposal.md)"] });
    const survivingPluginEngine = engineWithRules({ registry, plugin: project });
    expect((await survivingPluginEngine.resolve(request({ path: "plugin-policy.md" }), read)).via).toBe(
      "allowRule",
    );
    expect((await survivingPluginEngine.resolve(request({ path: "later-policy.md" }), read)).via).toBe(
      "allowRule",
    );
    expect((await survivingPluginEngine.resolve(request({ path: "original.md" }), read)).via).toBe(
      "allowRule",
    );
    expect((await survivingPluginEngine.resolve(request({ path: "after-ordered-disposal.md" }), read)).via).toBe(
      "ask",
    );
    expect(registry.policyRules.map((rule) => rule.name)).toEqual([
      "plugin-allow:plugin-policy.md",
      "project-permission-rules",
      "plugin-allow:later-policy.md",
    ]);
  });

  it("updates and disposes the stable wrapper through the production kernel adapter", async () => {
    const root = await tempRoot("kernel");
    await writeConfig(root, { permissions: originalConfig });
    const first = await createKernelSession(root);
    const second = await createKernelSession(root);
    const wrapper = first.registry.policyRules[0]!;

    expect((await first.permission.resolve(request({ path: "original.md" }), read)).via).toBe("allowRule");
    publishProjectRules(root, { allow: ["Read(kernel-update.md)"] });
    expect(first.registry.policyRules[0]).toBe(wrapper);
    for (const session of [first, second]) {
      expect((await session.permission.resolve(request({ path: "kernel-update.md" }), read)).via).toBe(
        "allowRule",
      );
      expect((await session.permission.resolve(request({ path: "original.md" }), read)).via).toBe("ask");
    }

    await first.dispose();
    await second.dispose();
    publishProjectRules(root, { allow: ["Read(after-kernel-dispose.md)"] });
    expect(wrapper.match(request({ path: "kernel-update.md" }))).toBe("allow");
    expect(wrapper.match(request({ path: "after-kernel-dispose.md" }))).toBe("skip");
    await writeConfig(root, { permissions: { allow: ["Read(not-retained.md)"] } });
    const next = await createKernelSession(root);
    expect((await next.permission.resolve(request({ path: "original.md" }), read)).via).toBe("ask");
    expect((await next.permission.resolve(request({ path: "not-retained.md" }), read)).via).toBe(
      "allowRule",
    );
  });

  it("does not register or retain a session disposed during asynchronous activation", async () => {
    const root = await tempRoot("dispose-in-flight");
    await writeConfig(root, { permissions: originalConfig });
    const gate = deferred<void>();
    const started = deferred<void>();
    vi.spyOn(permissions, "loadInnocenceConfig").mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      return { permissions: originalConfig };
    });
    const plugin = projectRulesPlugin(root);
    const registerPolicyRule = vi.fn();
    const activation = plugin.activate({
      registerTool: vi.fn(),
      registerProvider: vi.fn(),
      registerSkill: vi.fn(),
      registerPolicyRule,
      registerMessageProcessor: vi.fn(),
      registerToolMiddleware: vi.fn(),
      log: vi.fn(),
    });
    await started.promise;
    await plugin.dispose?.();
    publishProjectRules(root, { allow: ["Read(during-disposal.md)"] });
    gate.resolve();
    await activation;

    expect(registerPolicyRule).not.toHaveBeenCalled();
    const next = await mountSession(projectRulesPlugin(root));
    const engine = engineWithRules(next);
    expect((await engine.resolve(request({ path: "original.md" }), read)).via).toBe("allowRule");
    expect((await engine.resolve(request({ path: "during-disposal.md" }), read)).via).toBe("ask");
  });

  it("does not retain a publication snapshot after the last subscription exits", async () => {
    const root = await tempRoot("no-dangling-root");
    await writeConfig(root, { permissions: originalConfig });
    const first = await mountSession(projectRulesPlugin(root));
    await first.registry.dispose();
    publishProjectRules(root, { allow: ["Read(not-retained.md)"] });
    await writeConfig(root, { permissions: { allow: ["Read(not-retained.md)"] } });
    const next = await mountSession(projectRulesPlugin(root));
    const engine = engineWithRules(next);
    expect((await engine.resolve(request({ path: "original.md" }), read)).via).toBe("ask");
    expect((await engine.resolve(request({ path: "not-retained.md" }), read)).via).toBe("allowRule");
  });

  it("assembles the project plugin from the workspace root instead of the stale MCP config snapshot", async () => {
    const root = await tempRoot("assembly");
    await writeConfig(root, { permissions: originalConfig });
    const snapshot = await mcpConfiguration.readMcpSettings(root, path.join(root, "no-user-config"), async () => ({
      permissions: { allow: ["Read(stale.md)"] }, mcpServers: {},
    }));
    const stale = vi.spyOn(mcpConfiguration, "readMcpSettings").mockResolvedValueOnce(snapshot);
    const manifestRoot = path.join(root, "plugins");
    await fs.mkdir(manifestRoot, { recursive: true });
    await fs.writeFile(path.join(manifestRoot, "manifest.json"), JSON.stringify({ plugins: [] }), "utf8");
    const boot = {
      builtinRoot: manifestRoot,
      importPlugin: vi.fn(),
      resolveBuiltinSet: vi.fn(async () => ({ entries: [], active: [], skipped: [], warnings: [] })),
      pluginInventory: vi.fn(),
      mountAtRoot: vi.fn(),
      mountEntries: vi.fn(),
      loaderEntryIds: () => [],
      createSessionScope: vi.fn(),
      watchPlugin: vi.fn(),
      dispose: vi.fn(),
    } as unknown as PluginBoot;
    vi.mocked(createPluginBoot).mockResolvedValueOnce(boot);
    const composition = createSessionComposition({
      resolvePaths: () => ({ kernelPath: path.join(root, "kernel.js"), builtinRoot: manifestRoot }),
      getWorkspaceRoot: () => root,
      getUserPluginRoot: () => path.join(root, "no-user-plugins"),
      getMemoryUserRoot: () => path.join(root, "no-user-config"),
      enableHmrWatcher: false,
      log: () => {},
    });
    const plugins = await composition.composePlugins(root);
    await composition.disposePluginBoot();

    expect(stale).toHaveBeenCalled();
    expect(plugins.filter((plugin) => plugin.name === "project-permission-rules")).toHaveLength(1);
    const project = plugins.find((plugin) => plugin.name === "project-permission-rules") as HarnessPlugin;
    const registry = new PluginRegistry();
    registries.push(registry);
    await registry.load([project]);

    const engine = engineWithRules({ registry, plugin: project });
    expect((await engine.resolve(request({ path: "original.md" }), read)).via).toBe("allowRule");
    expect((await engine.resolve(request({ path: "stale.md" }), read)).via).toBe("ask");
    publishProjectRules(root, { allow: ["Read(assembled-update.md)"] });
    expect((await engine.resolve(request({ path: "assembled-update.md" }), read)).via).toBe("allowRule");
    expect((await engine.resolve(request({ path: "original.md" }), read)).via).toBe("ask");
    await registry.dispose();
    expect(boot.dispose).toHaveBeenCalledOnce();
  });
});


it.runIf(process.platform === "win32")("启动及重载的旧短名拒绝规则也保护同一个长名目标，不把旧允许扩大到长名", async () => {
  const root = await tempRoot("existing-short");
  const folder = "OriginalLongName";
  await fs.mkdir(path.join(root, folder));
  const short = execFileSync(process.env.ComSpec ?? "cmd.exe",
    ["/d", "/s", "/c", "for %D in (OriginalLongName) do @echo %~snxD"],
    { encoding: "utf8", cwd: root, windowsHide: true }).trim();
  if (!short.includes("~")) return;
  const spec = "Read(" + short + "/doc.txt)";
  const config = { allow: ["Read(**)"], deny: [spec] };
  await writeConfig(root, { permissions: config });
  const app = await createKernelSession(root);
  const input = request({ path: folder + "/doc.txt" });
  expect((await app.permission.resolve(input, read)).via).toBe("denyRule");
  publishProjectRules(root, { allow: [spec] });
  expect((await app.permission.resolve(input, read)).via).toBe("ask");
  publishProjectRules(root, config);
  expect((await app.permission.resolve(input, read)).via).toBe("denyRule");
  expect((await app.permission.resolve(request({ path: folder + "/other" }), read)).via).toBe("allowRule");
});

it.runIf(process.platform === "win32")("同一项目的扩展路径、普通路径和可用短名订阅同步更新", async () => {
  const root = await tempRoot("aliases");
  await writeConfig(root, { permissions: { allow: ["Read(x)"] } });
  const long = await fs.realpath(root);
  const short = execFileSync(process.env.ComSpec ?? "cmd.exe",
    ["/d", "/s", "/c", "for %D in (.) do @echo %~fsD"],
    { cwd: root, encoding: "utf8", windowsHide: true }).trim();
  const names = new Set([root, long, ...(path.isAbsolute(short) && !short.includes("�") ? [short] : [])]);
  const forms = [...names].flatMap((key) => [key, path.toNamespacedPath(key)]);
  const live = await Promise.all(forms.map(createKernelSession));
  const decisions = () => Promise.all(live.map(async app =>
    (await app.permission.resolve(request({ path: "x" }), read)).via));
  expect(await decisions()).toEqual(live.map(() => "allowRule"));
  publishProjectRules(long, { deny: ["Read(x)"] });
  expect(await decisions()).toEqual(live.map(() => "denyRule"));
  publishProjectRules(path.toNamespacedPath(root), {});
  expect(await decisions()).toEqual(live.map(() => "ask"));
});
