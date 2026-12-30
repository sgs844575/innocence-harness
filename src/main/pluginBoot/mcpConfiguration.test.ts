import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { expect, it, vi } from "vitest";
import { saveMcpServer } from "@innocenceharness/plugin-mcp/settings";
import { loadMcpSessionConfig, prepareConnections, readMcpSettings } from "./mcpConfiguration";
import { parsePluginConfigLayer, type ConfigurationGap } from "./configSources";
import { resolveEntries } from "./pluginEntries";
import { connectionReuse, connectionValidity } from "./connectionValidity";
import { bundleServerName, mapBundleServers } from "./bundleCapabilities";
import { createConnectionHost } from "../connections/host";
import type { ConnectionInteraction } from "../connections/contract";
import { bundleManifests, readBundleServers } from "@innocenceharness/harness-plugin-catalog";
import { createMcpSettingsService } from "../mcpSettingsService";

it("stores user servers in the data root and merges project overrides into production configuration", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mcp-user-"));
  try {
    const service = createMcpSettingsService(() => [], () => root);
    await service.mcpSettingsSave(null, "shared", { command: "run", timeout: 30000 }, true);
    await saveMcpServer({ directory: root }, "remote", { url: "https://example.test" }, true);
    expect((await service.mcpSettingsList(null)).shared.timeout).toBe(30000);
    expect(await fs.stat(path.join(root, "config.json"))).toBeTruthy();
    const result = await loadMcpSessionConfig("project", root, async () => ({ permissions: { allow: ["Read"] }, mcpServers: { shared: { command: "project", disabled: true } } }));
    expect(result.mcpServers).toMatchObject({ remote: { url: "https://example.test" }, shared: { command: "project", disabled: true } });
    expect(result.permissions).toEqual({ allow: ["Read"] });
    const imported = await service.mcpSettingsImport(null, '{"second":{"command":"run"}}');
    expect(imported.imported).toEqual(["second"]);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

async function bundle(root: string) {
  const file = path.join(root, bundleManifests[0]);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ name: "notes" }), "utf8");
  return file;
}

const server = { url: "https://example.test/allowed" };
const ref = { sessionId: "chat", createdAt: 1 };
async function withFiles(run: (root: string, home: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "connection-config-"));
  try {
    const root = path.join(dir, "repo");
    await fs.mkdir(root);
    await run(root, dir);
  } finally { await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
}

function open(root: string) {
  const authorize = vi.fn<ConnectionInteraction["authorize"]>(async () => ({ status: "none" }));
  const host = createConnectionHost({
    session: id => ({ id, createdAt: 1, title: "Notes", workspaceRoot: root }),
    pending: () => [], changed: vi.fn(), interaction: { authorize, elicit: vi.fn() },
  });
  const factory = host.factory({ ...ref, routeId: "main", permission: "ask", workspaceRoot: root });
  const controls = { retry: vi.fn(), invalidate: vi.fn() };
  return { host, factory, authorize, controls };
}

it("外部修改配置优先核实来源，即使值相同也不能借用原订阅", () => withFiles(async (root, home) => {
  const { host, factory, controls } = open(root);
  await saveMcpServer({ directory: home }, "notes", server, true);
  const snapshot = await readMcpSettings(root, home);
  const runtime = prepareConnections(snapshot, {}, factory)("base");
  const link = runtime.connectionScope!.bind("notes", "http", controls);
  expect(await link.current()).toBe(true);
  expect(host.list(ref).rows[0].source).toBe("user");
  await saveMcpServer(root, "notes", server, true);
  expect(await snapshot.reusable()).toBe(false);
  expect(await link.current()).toBe(false);
  expect(controls.invalidate).toHaveBeenCalledOnce();
  const fresh = prepareConnections(await readMcpSettings(root, home), {}, factory)("base");
  const project = fresh.connectionScope!.bind("notes", "http", controls);
  expect(project.partition).not.toBe(link.partition);
  expect(host.list(ref).rows[0].source).toBe("project");
  await saveMcpServer(root, "notes", { ...server, disabled: true }, false);
  await host.revalidate();
  expect(host.list(ref).rows[0].reason).toBe("stale");
  await host.dispose();
}));

it("项目配置损坏或形状非法时不启用同名用户服务，修复后重新装配", () => withFiles(async (root, home) => {
  await saveMcpServer({ directory: home }, "notes", server, true);
  await saveMcpServer(root, "notes", { ...server, disabled: true }, true);
  const file = path.join(root, ".innocence", "config.json");
  const valid = await readMcpSettings(root, home);
  expect(valid.servers).toMatchObject({ notes: { disabled: true } });
  for (const raw of ["{", "[]", "null", '{"mcpServers":null}', '{"mcpServers":[]}']) {
    await fs.writeFile(file, raw, "utf8");
    expect(await valid.reusable()).toBe(false);
    expect((await readMcpSettings(root, home)).servers).toEqual({});
  }
  await fs.writeFile(file, "{}", "utf8");
  const recovered = await readMcpSettings(root, home);
  expect(recovered.servers).toMatchObject({ notes: server });
  expect(recovered.source("notes")).toBe("user");
  await fs.writeFile(path.join(home, "config.json"), "{", "utf8");
  expect((await readMcpSettings(root, home)).servers).toEqual({});
}));

it("同路径替换真实目录会让旧确认失效，新装配不沿用凭据归属", () => withFiles(async (root, home) => {
  const { host, factory, authorize, controls } = open(root);
  await saveMcpServer({ directory: home }, "notes", server, true);
  async function bind() {
    const scope = prepareConnections(await readMcpSettings(root, home), {}, factory)("base").connectionScope!;
    return scope.bind("notes", "http", controls);
  }
  const old = await bind();
  const confirm = () => old.authorize!({ ...server, name: "notes" }, new AbortController().signal);
  expect(await confirm()).toMatchObject({ status: "none" });
  const previous = authorize.mock.calls[0][0];
  expect(await previous.verify!()).toBe(true);
  await fs.rename(root, root + "-prior");
  await fs.mkdir(root);
  expect(await previous.verify!()).toBe(false);
  expect(await confirm()).toMatchObject({ status: "declined" });
  const current = await bind();
  expect(current.partition).not.toEqual(old.partition);
  expect(await current.current()).toBe(true);
  expect(authorize).toHaveBeenCalledOnce();
  await host.dispose();
}));

it("同路由同名的配置组和插件服务向状态和原卡交付一致的可区别来源", () => withFiles(async (root, home) => {
  const { host, factory, controls, authorize } = open(root);
  await saveMcpServer(root, "notes", server, true);
  await bundle(root);
  const entries = [
    { id: "group:primary", name: "kernel:group", config: { id: "primary" } },
    { id: "mcp", name: "mcp" }, { id: "info", name: "info" },
  ];
  let active = entries;
  const verify = connectionValidity(entries, async () => ({ entries: active, skipped: [], active: [], warnings: [] }),
    new Map([["info", root]]), () => home);
  const managed = prepareConnections(await readMcpSettings(root, home), {}, factory, verify);
  const link = { servers: { notes: server } };
  await fs.writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: link.servers }), "utf8");
  const plugin = mapBundleServers("info", (await readBundleServers(root)).servers);
  const targets = [
    managed("base"), managed("one", link, undefined, ["primary"]),
    managed("two", link, undefined, ["primary"]), managed("plugin:info", { servers: plugin }, "info"),
  ].map((runtime, i) => {
    const name = i === 3 ? bundleServerName("info", "notes") : "notes";
    return { name, connection: runtime.connectionScope!.bind(name, "http", controls) };
  });
  for (const { name, connection } of targets)
    expect(await connection.authorize!({ name, ...server }, new AbortController().signal)).toMatchObject({ status: "none" });
  const rows = host.list(ref).rows;
  expect(rows.map(r => r.name)).toEqual(Array(4).fill("notes"));
  expect(rows.map(r => r.source)).toEqual(["project", "group", "group", "plugin"]);
  expect(rows[1].group).toContain("primary");
  expect(rows[1].group).not.toEqual(rows[2].group);
  expect(rows[3].plugin).toBe("info");
  expect(new Set(targets.map(t => t.connection.partition)).size).toBe(4);
  expect(authorize.mock.calls.map(([owner]) => owner.source)).toEqual(rows.map(({ source, routeId, group, plugin }) =>
    ({ source, routeId, group, plugin })));
  await fs.writeFile(path.join(root, ".mcp.json"), "{}", "utf8");
  active = entries.slice(1);
  await host.revalidate();
  expect(host.list(ref).rows.map(r => r.reason)).toEqual(["firstTry", "stale", "stale", "stale"]);
  await host.dispose();
}));

it("无法读取配置层时，解析器的默认启用状态不能当作重连许可", async () => {
  const entries = [{ name: "mcp", id: "mcp" }];
  const verify = connectionValidity(entries, async () => ({
    entries, active: ["mcp"], skipped: [], warnings: [], configurationGaps: ["all"],
  }), new Map(), () => "");
  expect(await verify({ key: "base", name: "test", definition: server })).toBe(false);
});

const manifest = [{ id: "mcp", dependencies: [] }];
const group = { entries: [{ id: "mcp", config: { servers: { notes: server } } }] };
function layers(project: unknown = {}) {
  const configurationGaps: ConfigurationGap[] = [];
  const options = {
    knownKeys: ["mcp", "skills"],
    onWarning: (_: string, gap?: ConfigurationGap) => { if (gap) configurationGaps.push(gap); },
  };
  const user = parsePluginConfigLayer({
    plugins: { mcp: { config: { servers: { notes: server } } } }, groups: { info: group },
  }, options);
  const source = parsePluginConfigLayer(project, options);
  return { ...resolveEntries(manifest, user, source), configurationGaps };
}

it.each([
  [{ plugins: { mcp: { enabled: "false" } } }, false, false],
  [{ plugins: [] }, false, false],
  [{ groups: [] }, true, false],
  [{ groups: { info: { entries: [{ id: "mcp", disabled: "true" }] } } }, true, false],
  [{ plugins: { skills: "true" } }, true, true],
  [{ groups: { info: group } }, true, false],
  [{ plugins: { mcp: { config: { servers: { notes: server } } } } }, false, true],
  [{}, true, true],
] as const)("配置覆盖和来源复核 %j", async (project, base, nested) => {
  const previous = layers();
  const verify = connectionValidity(previous.entries, async () => layers(project), new Map(), () => "");
  const target = { name: "notes", definition: server, layer: "user" as const };
  expect(await verify({ ...target, key: "base", rootId: "mcp" })).toBe(base);
  expect(await verify({ ...target, key: "group", rootId: "group:info" })).toBe(nested);
});

it("首次声明、外部停用、同值跨层、组内增删与插件空清单变化都会阻止旧工具复用", () => withFiles(async root => {
  const file = await bundle(root);
  const state = layers();
  let active = state;
  const check = connectionReuse(state, async () => active, new Map([["docs", root]]), () => root);
  check.observe("docs", { servers: {}, declared: [] });
  expect(await check.current()).toBe(true);
  for (const next of [{ plugins: { mcp: false } }, { groups: { info: group } }, { groups: { added: group } }]) {
    active = layers(next);
    expect(await check.current()).toBe(false);
  }
  active = state;
  expect(await check.current()).toBe(true);
  await fs.writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { notes: server } }), "utf8");
  expect(await check.current()).toBe(false);
  await fs.writeFile(path.join(root, ".mcp.json"), JSON.stringify({ notes: { ...server, disabled: true } }), "utf8");
  expect(await check.current()).toBe(false);
  await fs.unlink(path.join(root, ".mcp.json"));
  expect(await check.current()).toBe(true);
  await fs.unlink(file);
  expect(await check.current()).toBe(false);
}));

it("仅改变同值服务声明层也不复用持久凭据", () => withFiles(async (root, home) => {
  const { host, factory, controls } = open(root);
  const snapshot = await readMcpSettings(root, home);
  const partitions = (["project", "user"] as const).map(layer => {
    const mount = prepareConnections(snapshot, {}, factory, undefined, { mcp: layer });
    return mount("base", { servers: { notes: server } }).connectionScope!.bind("notes", "http", controls).partition;
  });
  expect(partitions[0]).not.toEqual(partitions[1]);
  await host.dispose();
}));

it("组内引用普通服务时，同值从用户改为项目声明后不沿用凭据", () => withFiles(async (root, home) => {
  const { host, factory, controls } = open(root);
  const bind = async () => {
    const mount = prepareConnections(await readMcpSettings(root, home), {}, factory, undefined, { "group:office": "user" });
    return mount("group", undefined, undefined, ["office"]).connectionScope!.bind("notes", "http", controls);
  };
  await saveMcpServer({ directory: home }, "notes", server, true);
  const before = await bind();
  expect(await before.current()).toBe(true);
  await saveMcpServer(root, "notes", server, true);
  expect(await before.current()).toBe(false);
  const now = await bind();
  expect(await now.current()).toBe(true);
  expect(before.partition).not.toEqual(now.partition);
  expect(host.list(ref).rows[0].source).toBe("group");
  await host.dispose();
}));

it("显式组与插件在复用之前检查实际目录身份，其他独立服务器配置不影响它们", () => withFiles(async (root, home) => {
  const { host, factory } = open(root);
  const guards: Array<() => Promise<boolean>> = [];
  const mount = prepareConnections(await readMcpSettings(root, home), {}, options => {
    guards.push(options.reusable!);
    return factory(options);
  });
  mount("group", { servers: { notes: server } }, undefined, ["common"]);
  mount("plugin", { servers: { notes: server } }, "docs");
  await saveMcpServer(root, "other", server, true);
  expect(await Promise.all(guards.map(check => check()))).toEqual([true, true]);
  await fs.rename(root, root + "-old");
  await fs.mkdir(root);
  expect(await Promise.all(guards.map(check => check()))).toEqual([false, false]);
  await host.dispose();
}));
